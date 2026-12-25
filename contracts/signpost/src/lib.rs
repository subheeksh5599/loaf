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
const MIN_WAIT: u64 = 300;
const MAX_WAIT: u64 = 90 * DAY;
const LEDGERS_PER_DAY: u32 = 17_280;
/// Label holding the payment record: `_signpost.<domain>`.
const LABEL: &[u8; 10] = b"\x09_signpost";
const TAG: &[u8; 11] = b"v=signpost1";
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
}

/// The newest proven address for a domain.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Record {
    pub address: Address,
    pub signed_at: u64,
    pub expires: u64,
}

/// Money waiting for a domain that has not published an address yet.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Waiting {
    pub domain: Bytes,
    pub token: Address,
    pub amount: i128,
    pub deadline: u64,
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
pub struct Signpost;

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

/// Exactly `v=signpost1 addr=<G... or C...>`, and exactly one such record.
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

/// Proves `domain`'s address and remembers it. An older signature never replaces a newer one.
fn prove_address(env: &Env, domain: &Bytes, links: &Vec<Link>) -> Address {
    let proof = dnssec::verify(env, &roots(env), links);
    let mut expected = Bytes::from_array(env, LABEL);
    expected.append(domain);
    if proof.owner != expected {
        panic_with_error!(env, Error::WrongDomain)
    }
    let address = address_in(env, &proof.records);
    let key = Key::Record(domain.clone());
    let store = env.storage().persistent();
    if let Some(known) = store.get::<_, Record>(&key) {
        if proof.inception < known.signed_at || (proof.inception == known.signed_at && address != known.address) {
            panic_with_error!(env, Error::StaleRecord)
        }
    }
    store.set(&key, &Record { address: address.clone(), signed_at: proof.inception, expires: proof.expires });
    // Outlives every signature it guards against.
    store.extend_ttl(&key, 60 * LEDGERS_PER_DAY, 90 * LEDGERS_PER_DAY);
    address
}

fn bump(env: &Env) {
    env.storage().instance().extend_ttl(30 * LEDGERS_PER_DAY, 90 * LEDGERS_PER_DAY);
}

#[contractimpl]
impl Signpost {
    /// `roots`: SHA-256 DS digests of the ICANN root keys. Fixed for good: there is no admin.
    pub fn __constructor(env: Env, roots: Vec<BytesN<32>>) {
        if roots.is_empty() {
            panic_with_error!(&env, Error::Malformed)
        }
        env.storage().instance().set(&Key::Roots, &roots);
    }

    /// Checks any signed TXT record set. Changes nothing.
    pub fn prove(env: Env, links: Vec<Link>) -> Proven {
        let p = dnssec::verify(&env, &roots(&env), &links);
        Proven { owner: p.owner, records: p.records, signed_at: p.inception, expires: p.expires }
    }

    /// Proves `domain`'s address and pays it in the same transaction.
    /// `domain` is in lowercase DNS wire form. The payer signs the domain, token and amount.
    pub fn pay(env: Env, from: Address, domain: Bytes, token: Address, amount: i128, links: Vec<Link>) -> Address {
        from.require_auth_for_args((domain.clone(), token.clone(), amount).into_val(&env));
        if amount <= 0 {
            panic_with_error!(&env, Error::BadAmount)
        }
        bump(&env);
        let to = prove_address(&env, &domain, &links);
        TokenClient::new(&env, &token).transfer(&from, &to, &amount);
        Paid { domain, from, to: to.clone(), token, amount }.publish(&env);
        to
    }

    /// Holds money for a domain with no address yet. Returns the sender's payment number.
    pub fn hold(env: Env, from: Address, domain: Bytes, token: Address, amount: i128, deadline: u64) -> u32 {
        from.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, Error::BadAmount)
        }
        if domain.len() < 3 || domain.len() > 240 || domain.get_unchecked(domain.len() - 1) != 0 {
            panic_with_error!(&env, Error::Malformed)
        }
        let wait = deadline.saturating_sub(env.ledger().timestamp());
        if !(MIN_WAIT..=MAX_WAIT).contains(&wait) {
            panic_with_error!(&env, Error::BadDeadline)
        }
        bump(&env);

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
        store.set(&key, &Waiting { domain: domain.clone(), token: token.clone(), amount, deadline });
        store.extend_ttl(&key, live, live);
        Held { domain, from, number, token, amount, deadline }.publish(&env);
        number
    }

    /// Sends held money to the address its domain proves. Anyone may submit the proof.
    pub fn claim(env: Env, from: Address, number: u32, links: Vec<Link>) -> Address {
        let key = Key::Waiting(from.clone(), number);
        let store = env.storage().persistent();
        let Some(w) = store.get::<_, Waiting>(&key) else { panic_with_error!(&env, Error::NotFound) };
        if env.ledger().timestamp() >= w.deadline {
            panic_with_error!(&env, Error::DeadlinePassed)
        }
        bump(&env);
        let to = prove_address(&env, &w.domain, &links);
        store.remove(&key);
        TokenClient::new(&env, &w.token).transfer(&env.current_contract_address(), &to, &w.amount);
        Claimed { domain: w.domain, from, number, to: to.clone(), amount: w.amount }.publish(&env);
        to
    }

    /// Returns unclaimed money to its sender once the deadline passes. Anyone may call it.
    pub fn refund(env: Env, from: Address, number: u32) {
        let key = Key::Waiting(from.clone(), number);
        let store = env.storage().persistent();
        let Some(w) = store.get::<_, Waiting>(&key) else { panic_with_error!(&env, Error::NotFound) };
        if env.ledger().timestamp() < w.deadline {
            panic_with_error!(&env, Error::TooEarly)
        }
        bump(&env);
        store.remove(&key);
        TokenClient::new(&env, &w.token).transfer(&env.current_contract_address(), &from, &w.amount);
        Refunded { domain: w.domain, from, number, amount: w.amount }.publish(&env);
    }

    pub fn waiting(env: Env, from: Address, number: u32) -> Option<Waiting> {
        env.storage().persistent().get(&Key::Waiting(from, number))
    }

    /// The newest proven record, or nothing once its signatures have run out.
    pub fn resolve(env: Env, domain: Bytes) -> Option<Record> {
        let record: Record = env.storage().persistent().get(&Key::Record(domain))?;
        (env.ledger().timestamp() <= record.expires).then_some(record)
    }
}
