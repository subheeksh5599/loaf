#![no_std]
//! Pay a website name. The contract checks the domain's DNSSEC signatures itself,
//! from the ICANN root key down, and sends money only to the address they prove.

mod dnssec;
mod rsa;
#[cfg(test)]
mod test;

pub use dnssec::Link;
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token::TokenClient, Address,
    Bytes, BytesN, Env, IntoVal, Vec,
};

const DAY: u64 = 86_400;
/// Added to the settling time, so a domain always has a chance to collect.
const MIN_EXTRA: u64 = 300;
/// Short enough that a domain lapsing after the payment cannot normally be resold before the refund.
const MAX_WAIT: u64 = 30 * DAY;
const LEDGERS_PER_DAY: u32 = 17_280;
/// Longest order number.
const MAX_ORDER: u32 = 64;
/// Label holding the payment record: `_loaf.<domain>`, or `<person>._loaf.<domain>`.
const LABEL: &[u8; 6] = b"\x05_loaf";
const TAG: &[u8; 7] = b"v=loaf1";
const ADDR: &[u8; 6] = b" addr=";

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    Malformed = 1,
    UntrustedKey = 2,
    BadKey = 3,
    BadSignature = 4,
    UnsupportedAlgorithm = 5,
    SignatureExpired = 6,
    SignatureNotYetValid = 7,
    WrongZone = 8,
    Wildcard = 9,
    WrongDomain = 10,
    NoPaymentRecord = 11,
    AmbiguousRecord = 12,
    BadAddress = 13,
    StaleRecord = 14,
    BadAmount = 15,
    BadDeadline = 16,
    NotFound = 17,
    DeadlinePassed = 18,
    TooEarly = 19,
    /// The domain changed its address and the new one has not settled.
    AddressChanged = 20,
    /// The address has not been published for long enough to collect waiting money.
    NotSettled = 21,
    /// The proven address is not the one the payer approved.
    WrongAddress = 22,
    /// The order number is too long.
    BadOrder = 23,
}

/// The newest proven address for a domain.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Record {
    pub address: Address,
    /// Signing time of the newest signature seen, and of the first one for this address.
    pub signed_at: u64,
    pub first_signed: u64,
    pub expires: u64,
    /// Earliest time this address can settle.
    pub ready_at: u64,
    /// Published for the whole settling time, and still published after it.
    pub settled: bool,
    /// It replaced another address.
    pub changed: bool,
    /// The last settled address, while a new one is settling.
    pub trusted: Option<Address>,
}

/// Money waiting for a domain that has not published an address yet.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Waiting {
    pub domain: Bytes,
    pub token: Address,
    pub amount: i128,
    pub deadline: u64,
    pub order: Bytes,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Proven {
    pub owner: Bytes,
    pub records: Vec<Bytes>,
    pub signed_at: u64,
    pub expires: u64,
}

#[contracttype]
enum Key {
    Roots,
    Delay,
    Record(Bytes),
    Count(Address),
    /// Keyed per sender so two people paying in one ledger never collide.
    Waiting(Address, u32),
}

#[contractevent]
pub struct Paid {
    #[topic]
    pub domain: Bytes,
    #[topic]
    pub from: Address,
    pub to: Address,
    pub token: Address,
    pub amount: i128,
    pub order: Bytes,
}

#[contractevent]
pub struct Held {
    #[topic]
    pub domain: Bytes,
    #[topic]
    pub from: Address,
    pub number: u32,
    pub token: Address,
    pub amount: i128,
    pub deadline: u64,
    pub order: Bytes,
}

#[contractevent]
pub struct Announced {
    #[topic]
    pub domain: Bytes,
    pub address: Address,
    pub ready_at: u64,
    pub changed: bool,
}

#[contractevent]
pub struct Claimed {
    #[topic]
    pub domain: Bytes,
    #[topic]
    pub from: Address,
    pub number: u32,
    pub to: Address,
    pub amount: i128,
}

#[contractevent]
pub struct Refunded {
    #[topic]
    pub domain: Bytes,
    #[topic]
    pub from: Address,
    pub number: u32,
    pub amount: i128,
}

#[contract]
pub struct Loaf;

fn roots(env: &Env) -> Vec<BytesN<32>> {
    env.storage().instance().get(&Key::Roots).unwrap()
}

/// Joins a TXT record's length-prefixed strings.
fn txt(env: &Env, rdata: &Bytes) -> Bytes {
    let mut out = Bytes::new(env);
    let mut p = 0;
    while p < rdata.len() {
        let end = p + 1 + rdata.get_unchecked(p) as u32;
        if end > rdata.len() {
            panic_with_error!(env, Error::Malformed)
        }
        out.append(&rdata.slice(p + 1..end));
        p = end;
    }
    out
}

/// Exactly `v=loaf1 addr=<G... or C...>`, and exactly one such record.
fn address_in(env: &Env, records: &Vec<Bytes>) -> Address {
    let tag = Bytes::from_array(env, TAG);
    let mut found: Option<Bytes> = None;
    for rdata in records.iter() {
        let text = txt(env, &rdata);
        if text.len() >= tag.len() && text.slice(..tag.len()) == tag {
            if found.is_some() {
                panic_with_error!(env, Error::AmbiguousRecord)
            }
            found = Some(text);
        }
    }
    let Some(text) = found else { panic_with_error!(env, Error::NoPaymentRecord) };
    let start = tag.len() + ADDR.len() as u32;
    if text.len() != start + 56 || text.slice(tag.len()..start) != Bytes::from_array(env, ADDR) {
        panic_with_error!(env, Error::BadAddress)
    }
    let strkey = text.slice(start..);
    if !matches!(strkey.get_unchecked(0), b'G' | b'C') {
        panic_with_error!(env, Error::BadAddress)
    }
    // The host checks the strkey version and checksum.
    Address::from_string_bytes(&strkey)
}

fn delay(env: &Env) -> u64 {
    env.storage().instance().get(&Key::Delay).unwrap()
}

fn known(env: &Env, domain: &Bytes) -> Option<Record> {
    env.storage().persistent().get(&Key::Record(domain.clone()))
}

/// The DNS name that must hold `name`'s record. A person at a domain is written `<person>._loaf.<domain>`,
/// which already is that name; anything else is a domain and gets the label in front.
fn record_name(env: &Env, name: &Bytes) -> Bytes {
    let label = Bytes::from_array(env, LABEL);
    let person = 1 + name.get(0).unwrap_or(0) as u32;
    if person > 1 && name.len() > person + label.len() && name.slice(person..person + label.len()) == label {
        return name.clone();
    }
    let mut out = label;
    out.append(name);
    out
}

fn check_order(env: &Env, order: &Bytes) {
    if order.len() > MAX_ORDER {
        panic_with_error!(env, Error::BadOrder)
    }
}

fn prove_address(env: &Env, domain: &Bytes, links: &Vec<Link>) -> (Address, dnssec::Proof) {
    let proof = dnssec::verify(env, &roots(env), links);
    if proof.owner != record_name(env, domain) {
        panic_with_error!(env, Error::WrongDomain)
    }
    (address_in(env, &proof.records), proof)
}

/// Remembers a proof. An older signature never changes the address, and a changed address starts settling
/// again. Settling needs a signature made `delay` after the first one, so somebody who controlled the domain
/// only briefly cannot finish it.
fn remember(env: &Env, domain: &Bytes, address: &Address, proof: &dnssec::Proof) -> Record {
    let now = env.ledger().timestamp();
    let delay = delay(env);
    let mut next = Record {
        address: address.clone(),
        signed_at: proof.inception,
        first_signed: proof.inception,
        expires: proof.expires,
        ready_at: now + delay,
        settled: false,
        changed: false,
        trusted: None,
    };
    let old = known(env, domain);
    let fresh = old.as_ref().is_none_or(|k| k.address != *address);
    if let Some(k) = old {
        if fresh && proof.inception <= k.signed_at {
            panic_with_error!(env, Error::StaleRecord)
        }
        if !fresh {
            // Two payers may hold signatures of different ages for the same address. Both are fine; keep the newer.
            next = if proof.inception > k.signed_at {
                Record { signed_at: proof.inception, expires: proof.expires, ..k }
            } else {
                k
            };
            if !next.settled && now >= next.ready_at && proof.inception >= next.first_signed + delay {
                next.settled = true;
                next.trusted = None;
            }
        } else {
            next.trusted = if k.settled { Some(k.address) } else { k.trusted };
            if next.trusted.as_ref() == Some(address) {
                // The owner put the settled address back: nothing to wait for.
                next.ready_at = now;
                next.settled = true;
                next.trusted = None;
            } else {
                next.changed = true;
            }
        }
    }
    let key = Key::Record(domain.clone());
    let store = env.storage().persistent();
    store.set(&key, &next);
    // Outlives every signature it guards against.
    store.extend_ttl(&key, 60 * LEDGERS_PER_DAY, 90 * LEDGERS_PER_DAY);
    if fresh {
        Announced { domain: domain.clone(), address: address.clone(), ready_at: next.ready_at, changed: next.changed }
            .publish(env);
    }
    next
}

/// Takes a waiting payment out of storage, so it can only ever be paid out once.
fn take(env: &Env, from: &Address, number: u32) -> Option<Waiting> {
    let key = Key::Waiting(from.clone(), number);
    let w = env.storage().persistent().get(&key);
    env.storage().persistent().remove(&key);
    w
}

fn give_back(env: &Env, from: Address, number: u32, w: Waiting) {
    TokenClient::new(env, &w.token).transfer(&env.current_contract_address(), &from, &w.amount);
    Refunded { domain: w.domain, from, number, amount: w.amount }.publish(env);
}

/// Rent for the contract itself. Large, so payers are never charged for it.
fn bump(env: &Env) {
    env.storage().instance().extend_ttl(60 * LEDGERS_PER_DAY, 90 * LEDGERS_PER_DAY);
}

#[contractimpl]
impl Loaf {
    /// `roots`: SHA-256 DS digests of the ICANN root keys. Fixed for good: there is no admin.
    /// `delay`: seconds an address must stay published before it settles.
    pub fn __constructor(env: Env, roots: Vec<BytesN<32>>, delay: u64) {
        if roots.is_empty() || delay > 7 * DAY {
            panic_with_error!(&env, Error::Malformed)
        }
        env.storage().instance().set(&Key::Roots, &roots);
        env.storage().instance().set(&Key::Delay, &delay);
        bump(&env);
    }

    /// Checks any signed TXT record set. Changes nothing.
    pub fn prove(env: Env, links: Vec<Link>) -> Proven {
        let p = dnssec::verify(&env, &roots(&env), &links);
        Proven { owner: p.owner, records: p.records, signed_at: p.inception, expires: p.expires }
    }

    /// Proves `domain`'s address and pays it in the same transaction, if it is `to`, the address the payer
    /// saw and signed for. Refused while a changed address is settling.
    /// `domain` is in lowercase DNS wire form. `order` is the shop's own order number, or empty.
    #[allow(clippy::too_many_arguments)]
    pub fn pay(
        env: Env,
        from: Address,
        domain: Bytes,
        token: Address,
        amount: i128,
        to: Address,
        order: Bytes,
        links: Vec<Link>,
    ) {
        from.require_auth_for_args((domain.clone(), token.clone(), amount, to.clone(), order.clone()).into_val(&env));
        check_order(&env, &order);
        if amount <= 0 {
            panic_with_error!(&env, Error::BadAmount)
        }
        let (address, proof) = prove_address(&env, &domain, &links);
        if address != to {
            panic_with_error!(&env, Error::WrongAddress)
        }
        let record = remember(&env, &domain, &address, &proof);
        if record.changed && !record.settled {
            panic_with_error!(&env, Error::AddressChanged)
        }
        TokenClient::new(&env, &token).transfer(&from, &to, &amount);
        Paid { domain, from, to, token, amount, order }.publish(&env);
    }

    /// Puts a domain's current address on record and starts its settling time. Anyone may call it.
    pub fn announce(env: Env, domain: Bytes, links: Vec<Link>) -> Record {
        let (address, proof) = prove_address(&env, &domain, &links);
        remember(&env, &domain, &address, &proof)
    }

    /// Holds money for a domain with no address yet. Returns the sender's payment number.
    pub fn hold(
        env: Env,
        from: Address,
        domain: Bytes,
        token: Address,
        amount: i128,
        deadline: u64,
        order: Bytes,
    ) -> u32 {
        from.require_auth();
        check_order(&env, &order);
        if amount <= 0 {
            panic_with_error!(&env, Error::BadAmount)
        }
        if domain.len() < 3 || domain.len() > 240 || domain.get_unchecked(domain.len() - 1) != 0 {
            panic_with_error!(&env, Error::Malformed)
        }
        let wait = deadline.saturating_sub(env.ledger().timestamp());
        if !(delay(&env) + MIN_EXTRA..=MAX_WAIT).contains(&wait) {
            panic_with_error!(&env, Error::BadDeadline)
        }

        let store = env.storage().persistent();
        let count = Key::Count(from.clone());
        let number: u32 = store.get(&count).unwrap_or(0) + 1;
        store.set(&count, &number);
        let live = 120 * LEDGERS_PER_DAY;
        store.extend_ttl(&count, live, live);

        // Record what arrived, so a token that takes a cut cannot spend other people's money.
        let client = TokenClient::new(&env, &token);
        let me = env.current_contract_address();
        let before = client.balance(&me);
        client.transfer(&from, &me, &amount);
        let amount = client.balance(&me) - before;
        if amount <= 0 {
            panic_with_error!(&env, Error::BadAmount)
        }

        let key = Key::Waiting(from.clone(), number);
        store.set(&key, &Waiting { domain: domain.clone(), token: token.clone(), amount, deadline, order: order.clone() });
        store.extend_ttl(&key, live, live);
        Held { domain, from, number, token, amount, deadline, order }.publish(&env);
        number
    }

    /// Sends held money to its domain's address, once that address has settled. Anyone may submit the proof.
    pub fn claim(env: Env, from: Address, number: u32, links: Vec<Link>) -> Address {
        let Some(w) = take(&env, &from, number) else { panic_with_error!(&env, Error::NotFound) };
        if env.ledger().timestamp() >= w.deadline {
            panic_with_error!(&env, Error::DeadlinePassed)
        }
        let (to, proof) = prove_address(&env, &w.domain, &links);
        if !remember(&env, &w.domain, &to, &proof).settled {
            panic_with_error!(&env, Error::NotSettled)
        }
        TokenClient::new(&env, &w.token).transfer(&env.current_contract_address(), &to, &w.amount);
        Claimed { domain: w.domain, from, number, to: to.clone(), amount: w.amount }.publish(&env);
        to
    }

    /// The sender takes held money back before it is collected.
    pub fn cancel(env: Env, from: Address, number: u32) {
        from.require_auth();
        let Some(w) = take(&env, &from, number) else { panic_with_error!(&env, Error::NotFound) };
        give_back(&env, from, number, w);
    }

    /// Returns unclaimed money to its sender once the deadline passes. Anyone may call it.
    pub fn refund(env: Env, from: Address, number: u32) {
        let Some(w) = take(&env, &from, number) else { panic_with_error!(&env, Error::NotFound) };
        if env.ledger().timestamp() < w.deadline {
            panic_with_error!(&env, Error::TooEarly)
        }
        give_back(&env, from, number, w);
    }

    /// Keeps the contract alive. Does nothing until 60 days are left. Anyone may call it.
    pub fn extend(env: Env) {
        bump(&env);
    }

    pub fn delay(env: Env) -> u64 {
        delay(&env)
    }

    /// Everything remembered about a domain, even after its signatures have run out.
    pub fn record(env: Env, domain: Bytes) -> Option<Record> {
        known(&env, &domain)
    }

    pub fn waiting(env: Env, from: Address, number: u32) -> Option<Waiting> {
        env.storage().persistent().get(&Key::Waiting(from, number))
    }

    /// The address other contracts may rely on: settled, and with signatures that have not run out.
    pub fn resolve(env: Env, domain: Bytes) -> Option<Address> {
        let r = known(&env, &domain)?;
        (r.settled && env.ledger().timestamp() <= r.expires).then_some(r.address)
    }
}
