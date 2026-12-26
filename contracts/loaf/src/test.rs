extern crate std;
use super::*;
use rand::{rngs::StdRng, SeedableRng};
use sha2::{Digest, Sha256};
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::StellarAssetClient,
    vec, IntoVal,
};
use std::{string::String as S, vec::Vec as V};

const NOW: u64 = 1_798_200_000;
const HOUR: u64 = 3600;
const G: &str = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const C: &str = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";

// ---------- a small DNS signer ----------

enum Signer {
    Rsa(std::boxed::Box<::rsa::RsaPrivateKey>),
    P256(p256::ecdsa::SigningKey),
    Ed(ed25519_dalek::SigningKey),
}

fn signer(alg: u8, seed: u64) -> Signer {
    let mut rng = StdRng::seed_from_u64(seed);
    match alg {
        8 => Signer::Rsa(std::boxed::Box::new(::rsa::RsaPrivateKey::new(&mut rng, 1024).unwrap())),
        13 => Signer::P256(p256::ecdsa::SigningKey::random(&mut rng)),
        _ => Signer::Ed(ed25519_dalek::SigningKey::generate(&mut rng)),
    }
}

impl Signer {
    fn alg(&self) -> u8 {
        match self {
            Signer::Rsa(_) => 8,
            Signer::P256(_) => 13,
            Signer::Ed(_) => 15,
        }
    }
    fn dnskey(&self, flags: u16) -> V<u8> {
        let mut out = flags.to_be_bytes().to_vec();
        out.extend([3, self.alg()]);
        match self {
            Signer::Rsa(k) => {
                use ::rsa::traits::PublicKeyParts;
                out.extend([3, 1, 0, 1]);
                out.extend(k.n().to_bytes_be());
            }
            Signer::P256(k) => out.extend(&k.verifying_key().to_encoded_point(false).as_bytes()[1..]),
            Signer::Ed(k) => out.extend(k.verifying_key().to_bytes()),
        }
        out
    }
    fn sign(&self, msg: &[u8]) -> V<u8> {
        match self {
            Signer::Rsa(k) => {
                k.sign(::rsa::Pkcs1v15Sign::new::<Sha256>(), &Sha256::digest(msg)).unwrap()
            }
            Signer::P256(k) => {
                use p256::ecdsa::signature::Signer as _;
                let sig: p256::ecdsa::Signature = k.sign(msg);
                sig.to_bytes().to_vec()
            }
            Signer::Ed(k) => {
                use ed25519_dalek::Signer as _;
                k.sign(msg).to_bytes().to_vec()
            }
        }
    }
}

fn wire(name: &str) -> V<u8> {
    let mut out = V::new();
    for l in name.split('.').filter(|l| !l.is_empty()) {
        out.push(l.len() as u8);
        out.extend(l.as_bytes());
    }
    out.push(0);
    out
}

fn labels(name: &str) -> u8 {
    name.split('.').filter(|l| !l.is_empty()).count() as u8
}

#[derive(Clone)]
struct Window {
    from: u64,
    to: u64,
}

fn blob(kind: u16, alg: u8, zone: &str, owner: &str, sig_labels: u8, w: &Window, mut rdatas: V<V<u8>>, sort: bool) -> V<u8> {
    if sort {
        rdatas.sort();
    }
    let mut out = kind.to_be_bytes().to_vec();
    out.extend([alg, sig_labels]);
    out.extend(300u32.to_be_bytes());
    out.extend((w.to as u32).to_be_bytes());
    out.extend((w.from as u32).to_be_bytes());
    out.extend([0, 1]);
    out.extend(wire(zone));
    for r in rdatas {
        out.extend(wire(owner));
        out.extend(kind.to_be_bytes());
        out.extend([0, 1]);
        out.extend(300u32.to_be_bytes());
        out.extend((r.len() as u16).to_be_bytes());
        out.extend(r);
    }
    out
}

fn ds(zone: &str, key: &[u8]) -> V<u8> {
    let mut pre = wire(zone);
    pre.extend(key);
    let mut out = std::vec![0, 1, key[3], 2];
    out.extend(Sha256::digest(&pre));
    out
}

fn txt_rdata(s: &str) -> V<u8> {
    let mut out = V::new();
    for part in s.as_bytes().chunks(255) {
        out.push(part.len() as u8);
        out.extend(part);
    }
    out
}

struct Zone {
    name: &'static str,
    ksk: Signer,
    zsk: Signer,
}

struct Dns {
    zones: [Zone; 3],
    window: Window,
    owner: S,
    sig_labels: Option<u8>,
    txt: V<S>,
    ksk_flags: u16,
}

impl Dns {
    fn new(algs: [u8; 3]) -> Self {
        let z = |i: usize, name| Zone { name, ksk: signer(algs[i], i as u64 * 2 + 1), zsk: signer(algs[i], i as u64 * 2 + 2) };
        Dns {
            zones: [z(0, ""), z(1, "com"), z(2, "shop.com")],
            window: Window { from: NOW - HOUR, to: NOW + 48 * HOUR },
            owner: "_loaf.shop.com".into(),
            sig_labels: None,
            txt: std::vec![std::format!("v=loaf1 addr={G}")],
            ksk_flags: 257,
        }
    }
    fn root(&self) -> V<u8> {
        ds("", &self.zones[0].ksk.dnskey(257))[4..].to_vec()
    }
    fn links(&self, env: &Env) -> Vec<Link> {
        let mut out = Vec::new(env);
        for i in 0..3 {
            let z = &self.zones[i];
            let (ksk, zsk) = (z.ksk.dnskey(self.ksk_flags), z.zsk.dnskey(256));
            let keys = blob(48, z.ksk.alg(), z.name, z.name, labels(z.name), &self.window, std::vec![ksk.clone(), zsk.clone()], true);
            let next = if i < 2 {
                let c = &self.zones[i + 1];
                blob(43, z.zsk.alg(), z.name, c.name, labels(c.name), &self.window, std::vec![ds(c.name, &c.ksk.dnskey(self.ksk_flags))], true)
            } else {
                let n = self.sig_labels.unwrap_or(labels(&self.owner));
                blob(16, z.zsk.alg(), z.name, &self.owner, n, &self.window, self.txt.iter().map(|t| txt_rdata(t)).collect(), true)
            };
            let b = |v: &[u8]| Bytes::from_slice(env, v);
            out.push_back(Link {
                ksk: b(&ksk),
                keys: b(&keys),
                keys_sig: b(&z.ksk.sign(&keys)),
                zsk: b(&zsk),
                next: b(&next),
                next_sig: b(&z.zsk.sign(&next)),
            });
        }
        out
    }
}

type Called<T, E> = Result<Result<T, E>, Result<soroban_sdk::Error, soroban_sdk::InvokeError>>;

/// The contract's own error, or `None` when the host refused (bad signature, bad address).
fn refusal<T, E>(r: Called<T, E>) -> Option<Error> {
    match r {
        Ok(_) => panic!("expected a refusal"),
        Err(Ok(e)) if e.is_type(soroban_sdk::xdr::ScErrorType::Contract) => {
            Some(Error::try_from(e).expect("known error code"))
        }
        Err(_) => None,
    }
}

// ---------- fixture ----------

struct T {
    env: Env,
    id: Address,
    token: Address,
    payer: Address,
    domain: Bytes,
}

impl T {
    fn new(dns: &Dns) -> Self {
        Self::with_roots(&[dns.root()])
    }
    fn with_roots(roots: &[V<u8>]) -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(NOW);
        let mut list: Vec<BytesN<32>> = Vec::new(&env);
        for r in roots {
            list.push_back(BytesN::from_array(&env, &r.clone().try_into().unwrap()));
        }
        let id = env.register(Loaf, (list, HOUR));
        let token = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
        // Contract addresses stand in for people, so no trustlines are needed.
        let payer = Address::generate(&env);
        StellarAssetClient::new(&env, &token).mint(&payer, &1_000);
        let domain = Bytes::from_slice(&env, &wire("shop.com"));
        T { env, id, token, payer, domain }
    }
    fn c(&self) -> LoafClient<'_> {
        LoafClient::new(&self.env, &self.id)
    }
    fn balance(&self, a: &Address) -> i128 {
        TokenClient::new(&self.env, &self.token).balance(a)
    }
    fn pay(&self, links: &Vec<Link>) -> Result<Address, Option<Error>> {
        self.pay_to(&Address::from_str(&self.env, C), links)
    }
    fn at(&self, time: u64) {
        self.env.ledger().set_timestamp(time);
    }
    fn hold(&self, deadline: u64) -> u32 {
        self.c().hold(&self.payer, &self.domain, &self.token, &100, &deadline, &Bytes::new(&self.env))
    }
    fn announce(&self, dns: &Dns) -> Record {
        self.c().announce(&self.domain, &dns.links(&self.env))
    }
    fn pay_to(&self, to: &Address, links: &Vec<Link>) -> Result<Address, Option<Error>> {
        match self.c().try_pay(&self.payer, &self.domain, &self.token, &100, to, &Bytes::new(&self.env), links) {
            Ok(Ok(())) => Ok(to.clone()),
            other => Err(refusal(other)),
        }
    }
    fn refused(&self, links: &Vec<Link>, want: Option<Error>) {
        assert_eq!(self.pay(links), Err(want));
        assert_eq!(self.balance(&self.payer), 1_000, "money moved on a refused proof");
    }
}

fn to_contract(dns: &mut Dns) {
    dns.txt = std::vec![std::format!("v=loaf1 addr={C}")];
}

// ---------- paying ----------

#[test]
fn pays_the_proven_address_with_every_algorithm() {
    for algs in [[8, 8, 8], [8, 13, 13], [8, 15, 15], [8, 8, 13], [8, 13, 15]] {
        let mut dns = Dns::new(algs);
        to_contract(&mut dns);
        let t = T::new(&dns);
        let to = t.pay(&dns.links(&t.env)).unwrap();
        assert_eq!(to, Address::from_str(&t.env, C));
        assert_eq!((t.balance(&to), t.balance(&t.payer)), (100, 900));
        assert_eq!(t.c().record(&t.domain).unwrap().address, to);
        assert_eq!(t.c().resolve(&t.domain), None, "not settled yet");
    }
}

#[test]
fn accepts_classic_addresses() {
    let dns = Dns::new([8, 13, 13]);
    let t = T::new(&dns);
    let issuer = Address::from_str(&t.env, G);
    // A classic account without a trustline cannot receive this token, so hold the proof alone.
    let proven = t.c().prove(&dns.links(&t.env));
    assert_eq!(address_in(&t.env, &proven.records), issuer);
}

#[test]
fn high_s_and_low_s_signatures_both_verify() {
    // p256 signs without normalising, so different seeds give both forms.
    let (mut high, mut low) = (0, 0);
    for hour in 1..13 {
        let mut dns = Dns::new([8, 13, 13]);
        to_contract(&mut dns);
        dns.window.from = NOW - hour * HOUR;
        let t = T::new(&dns);
        let links = dns.links(&t.env);
        if links.get(2).unwrap().next_sig.get(32).unwrap() >= 0x80 { high += 1 } else { low += 1 }
        assert!(t.pay(&links).is_ok());
    }
    assert!(high > 0 && low > 0);
}

#[test]
fn either_root_key_is_accepted_and_others_are_not() {
    let mut dns = Dns::new([8, 13, 13]);
    to_contract(&mut dns);
    let other = std::vec![7u8; 32];
    for roots in [[dns.root(), other.clone()], [other.clone(), dns.root()]] {
        let t = T::with_roots(&roots);
        assert!(t.pay(&dns.links(&t.env)).is_ok());
    }
    let t = T::with_roots(&[other]);
    t.refused(&dns.links(&t.env), Some(Error::UntrustedKey));
}

#[test]
fn payer_must_sign_the_domain_token_amount_and_address() {
    use soroban_sdk::testutils::{MockAuth, MockAuthInvoke};
    let mut dns = Dns::new([8, 13, 13]);
    to_contract(&mut dns);
    let t = T::new(&dns);
    let links = dns.links(&t.env);
    let to = Address::from_str(&t.env, C);
    let stranger = Address::generate(&t.env);
    let attempt = |signed: i128, sent: i128, approved: &Address, order: &[u8]| {
        let transfer = MockAuthInvoke { contract: &t.token, fn_name: "transfer", args: (&t.payer, &to, signed).into_val(&t.env), sub_invokes: &[] };
        t.env.mock_auths(&[MockAuth {
            address: &t.payer,
            invoke: &MockAuthInvoke { contract: &t.id, fn_name: "pay", args: (&t.domain, &t.token, signed, approved, Bytes::from_slice(&t.env, order)).into_val(&t.env), sub_invokes: &[transfer] },
        }]);
        t.c().try_pay(&t.payer, &t.domain, &t.token, &sent, &to, &Bytes::from_slice(&t.env, b"A-1042"), &links).is_ok()
    };
    assert!(!attempt(100, 101, &to, b"A-1042"));
    assert!(!attempt(100, 100, &stranger, b"A-1042"));
    assert!(!attempt(100, 100, &to, b"A-1043"), "a swapped order number");
    assert!(attempt(100, 100, &to, b"A-1042"));
}

#[test]
fn an_address_the_payer_did_not_see_is_never_paid() {
    let mut dns = Dns::new([8, 13, 13]);
    to_contract(&mut dns);
    let t = T::new(&dns);
    let shown = Address::generate(&t.env);
    assert_eq!(t.pay_to(&shown, &dns.links(&t.env)), Err(Some(Error::WrongAddress)));
}

// ---------- forged and broken proofs ----------

#[test]
fn every_flipped_byte_is_refused() {
    let mut dns = Dns::new([8, 13, 15]);
    to_contract(&mut dns);
    let t = T::new(&dns);
    let links = dns.links(&t.env);
    let mut tried = 0;
    for i in 0..3 {
        let l = links.get(i).unwrap();
        for field in 0..6 {
            let len = [&l.ksk, &l.keys, &l.keys_sig, &l.zsk, &l.next, &l.next_sig][field].len();
            for at in (0..len).step_by(7) {
                let mut bad = l.clone();
                let f = [&mut bad.ksk, &mut bad.keys, &mut bad.keys_sig, &mut bad.zsk, &mut bad.next, &mut bad.next_sig];
                let f = f.into_iter().nth(field).unwrap();
                f.set(at, f.get(at).unwrap() ^ 1);
                let mut all = links.clone();
                all.set(i, bad);
                assert!(t.pay(&all).is_err(), "link {i} field {field} byte {at}");
                tried += 1;
            }
        }
    }
    assert!(tried > 200);
    assert_eq!(t.balance(&t.payer), 1_000);
}

#[test]
fn wrong_ds_digest_is_refused() {
    let dns = Dns::new([8, 13, 13]);
    let t = T::new(&dns);
    let mut links = dns.links(&t.env);
    // The parent really signs a digest, but for somebody else's key.
    let (com, stranger) = (&dns.zones[1], signer(13, 99));
    let next = blob(43, 13, "com", "shop.com", 2, &dns.window, std::vec![ds("shop.com", &stranger.dnskey(257))], true);
    let mut l = links.get(1).unwrap();
    l.next = Bytes::from_slice(&t.env, &next);
    l.next_sig = Bytes::from_slice(&t.env, &com.zsk.sign(&next));
    links.set(1, l);
    t.refused(&links, Some(Error::UntrustedKey));
}

#[test]
fn records_out_of_canonical_order_are_refused() {
    let mut dns = Dns::new([8, 13, 13]);
    to_contract(&mut dns);
    dns.txt.push("another record".into());
    let t = T::new(&dns);
    let mut links = dns.links(&t.env);
    let mut l = links.get(2).unwrap();
    let mut rd: V<V<u8>> = dns.txt.iter().map(|s| txt_rdata(s)).collect();
    rd.sort();
    rd.reverse();
    // Same records, real signature, wrong order.
    l.next = Bytes::from_slice(&t.env, &blob(16, 13, "shop.com", &dns.owner, 3, &dns.window, rd, false));
    let good = links.clone();
    links.set(2, l);
    t.refused(&links, None);
    assert!(t.pay(&good).is_ok());
}

#[test]
fn signature_times_are_enforced_at_both_edges() {
    let mut dns = Dns::new([8, 13, 13]);
    to_contract(&mut dns);
    let t = T::new(&dns);
    let links = dns.links(&t.env);
    t.env.ledger().set_timestamp(dns.window.to + 1);
    t.refused(&links, Some(Error::SignatureExpired));
    t.env.ledger().set_timestamp(dns.window.from - 1);
    t.refused(&links, Some(Error::SignatureNotYetValid));
    t.env.ledger().set_timestamp(dns.window.to);
    assert!(t.pay(&links).is_ok());
}

#[test]
fn a_zone_cannot_speak_for_names_outside_it() {
    let mut dns = Dns::new([8, 13, 13]);
    // shop.com signs a record for a victim, including a lookalike suffix.
    for owner in ["_loaf.bank.com", "_loaf.notshop.com", "com"] {
        dns.owner = owner.into();
        let t = T::new(&dns);
        t.refused(&dns.links(&t.env), Some(Error::WrongZone));
    }
}

#[test]
fn a_real_proof_for_another_domain_is_refused() {
    let dns = Dns::new([8, 13, 13]);
    let mut t = T::new(&dns);
    t.domain = Bytes::from_slice(&t.env, &wire("bank.com"));
    t.refused(&dns.links(&t.env), Some(Error::WrongDomain));
}

#[test]
fn wildcard_answers_and_revoked_keys_are_refused() {
    let mut dns = Dns::new([8, 13, 13]);
    dns.sig_labels = Some(2);
    let t = T::new(&dns);
    t.refused(&dns.links(&t.env), Some(Error::Wildcard));

    let mut dns = Dns::new([8, 13, 13]);
    dns.ksk_flags = 257 | 0x80;
    let t = T::with_roots(&[ds("", &dns.zones[0].ksk.dnskey(dns.ksk_flags))[4..].to_vec()]);
    t.refused(&dns.links(&t.env), Some(Error::BadKey));
}

#[test]
fn unusable_records_are_refused() {
    let ok = std::format!("v=loaf1 addr={C}");
    let cases: [(V<S>, Option<Error>); 7] = [
        (std::vec!["v=spf1 -all".into()], Some(Error::NoPaymentRecord)),
        (std::vec![ok.clone(), std::format!("v=loaf1 addr={G}")], Some(Error::AmbiguousRecord)),
        (std::vec!["v=loaf1".into()], Some(Error::BadAddress)),
        (std::vec![std::format!("{ok} ")], Some(Error::BadAddress)),
        (std::vec![std::format!("v=loaf1 addr=S{}", &G[1..])], Some(Error::BadAddress)),
        (std::vec![std::format!("v=loaf12addr={C}")], Some(Error::BadAddress)),
        (std::vec![std::format!("v=loaf1 addr={}A", &C[..55])], None), // checksum
    ];
    for (txt, want) in cases {
        let mut dns = Dns::new([8, 13, 13]);
        dns.txt = txt;
        let t = T::new(&dns);
        t.refused(&dns.links(&t.env), want);
    }
}

/// The same domain publishing `address`, signed at `from`.
fn publishing(address: &Address, from: u64) -> Dns {
    let mut dns = Dns::new([8, 13, 13]);
    dns.window = Window { from, to: from + 48 * HOUR };
    dns.txt = std::vec![std::format!("v=loaf1 addr={}", to_std(address))];
    dns
}

#[test]
fn an_older_record_cannot_replace_a_newer_one() {
    let t = T::new(&Dns::new([8, 13, 13]));
    let (a, b) = (Address::from_str(&t.env, C), Address::from_str(&t.env, G));
    let old = publishing(&a, NOW - HOUR);
    t.announce(&old);
    t.announce(&publishing(&b, NOW - 60));
    // The old signature is still inside its dates, but it is refused.
    let replay = |d: &Dns| refusal(t.c().try_announce(&t.domain, &d.links(&t.env)));
    assert_eq!(replay(&old), Some(Error::StaleRecord));
    // Same signing second, different address: refuse rather than guess.
    assert_eq!(replay(&publishing(&a, NOW - 60)), Some(Error::StaleRecord));
    assert_eq!(t.pay(&old.links(&t.env)), Err(Some(Error::StaleRecord)));
}

#[test]
fn two_customers_can_pay_with_signatures_of_different_ages() {
    let t = T::new(&Dns::new([8, 13, 13]));
    let shop = Address::from_str(&t.env, C);
    let (older, newer) = (publishing(&shop, NOW - 120), publishing(&shop, NOW - 60));
    t.announce(&newer);
    // Prepared before the newer signature landed. Same address, so there is nothing to protect against.
    assert_eq!(t.pay_to(&shop, &older.links(&t.env)), Ok(shop.clone()));
    let r = t.c().record(&t.domain).unwrap();
    assert_eq!(r.signed_at, NOW - 60, "the newest signing time is kept");
    // Old signatures never help an address settle.
    t.at(NOW + 2 * HOUR);
    assert!(!t.announce(&older).settled);
}

// ---------- a domain that changes hands ----------

#[test]
fn a_changed_address_cannot_be_paid_until_it_settles() {
    let t = T::new(&Dns::new([8, 13, 13]));
    let (owner, thief) = (Address::from_str(&t.env, C), Address::generate(&t.env));
    t.at(NOW);
    assert!(t.pay_to(&owner, &publishing(&owner, NOW).links(&t.env)).is_ok());

    let stolen = publishing(&thief, NOW + 60);
    t.at(NOW + 60);
    // Refused even when nobody announced the change, and again while it settles.
    assert_eq!(t.pay_to(&thief, &stolen.links(&t.env)), Err(Some(Error::AddressChanged)));
    let r = t.announce(&stolen);
    assert_eq!((r.changed, r.settled, r.ready_at), (true, false, NOW + 60 + HOUR));
    t.at(NOW + 59 + HOUR);
    assert_eq!(t.pay_to(&thief, &publishing(&thief, NOW + 59 + HOUR).links(&t.env)), Err(Some(Error::AddressChanged)));
    // Time alone is not enough: the first signature proves nothing about today.
    t.at(NOW + 61 + HOUR);
    assert_eq!(t.pay_to(&thief, &stolen.links(&t.env)), Err(Some(Error::AddressChanged)));
    assert_eq!(t.balance(&thief), 0);
    // An honest move goes through once it has stayed published.
    assert!(t.pay_to(&thief, &publishing(&thief, NOW + 60 + HOUR).links(&t.env)).is_ok());
}

#[test]
fn an_owner_who_recovers_the_domain_is_paid_at_once() {
    let t = T::new(&Dns::new([8, 13, 13]));
    let (owner, thief) = (Address::from_str(&t.env, C), Address::generate(&t.env));
    t.at(NOW);
    t.announce(&publishing(&owner, NOW));
    t.at(NOW + HOUR);
    assert!(t.announce(&publishing(&owner, NOW + HOUR)).settled);
    assert_eq!(t.c().resolve(&t.domain), Some(owner.clone()));

    t.at(NOW + HOUR + 60);
    let r = t.announce(&publishing(&thief, NOW + HOUR + 60));
    assert_eq!((r.trusted, t.c().resolve(&t.domain)), (Some(owner.clone()), None));
    // A second change does not launder the first.
    let other = Address::generate(&t.env);
    t.at(NOW + HOUR + 90);
    assert_eq!(t.announce(&publishing(&other, NOW + HOUR + 90)).trusted, Some(owner.clone()));

    t.at(NOW + HOUR + 120);
    assert!(t.pay_to(&owner, &publishing(&owner, NOW + HOUR + 120).links(&t.env)).is_ok());
    // The thief's signature is now older than the owner's, so it is dead.
    t.at(NOW + 3 * HOUR);
    let stolen = publishing(&thief, NOW + HOUR + 60);
    assert_eq!(refusal(t.c().try_announce(&t.domain, &stolen.links(&t.env))), Some(Error::StaleRecord));
}

#[test]
fn waiting_money_is_not_collected_by_an_address_that_just_appeared() {
    let t = T::new(&Dns::new([8, 13, 13]));
    let thief = Address::generate(&t.env);
    let first = publishing(&thief, NOW);
    let n = t.hold(NOW + DAY);
    let claim = |d: &Dns| refusal(t.c().try_claim(&t.payer, &n, &d.links(&t.env)));
    assert_eq!(claim(&first), Some(Error::NotSettled));
    t.announce(&first);
    t.at(NOW + HOUR - 1);
    assert_eq!(claim(&publishing(&thief, NOW + HOUR - 1)), Some(Error::NotSettled));
    t.at(NOW + 2 * HOUR);
    // Control was lost after one signature: replaying it for the rest of its life gets nothing.
    assert_eq!(claim(&first), Some(Error::NotSettled));
    assert_eq!(t.balance(&t.id), 100);
    t.c().claim(&t.payer, &n, &publishing(&thief, NOW + HOUR).links(&t.env));
    assert_eq!(t.balance(&thief), 100);
}

#[test]
fn the_sender_can_take_waiting_money_back() {
    let dns = Dns::new([8, 13, 13]);
    let t = T::new(&dns);
    let n = t.hold(NOW + DAY);
    t.c().cancel(&t.payer, &n);
    assert_eq!((t.balance(&t.payer), t.balance(&t.id)), (1_000, 0));
    assert_eq!(refusal(t.c().try_cancel(&t.payer, &n)), Some(Error::NotFound));
    let n = t.hold(NOW + DAY);
    t.env.set_auths(&[]);
    assert!(t.c().try_cancel(&t.payer, &n).is_err(), "only the sender may cancel");
    assert_eq!(t.balance(&t.id), 100);
}

fn to_std(a: &Address) -> S {
    let s = a.to_string();
    let mut b = std::vec![0u8; s.len() as usize];
    s.copy_into_slice(&mut b);
    S::from_utf8(b).unwrap()
}

// ---------- money that waits ----------

#[test]
fn held_money_is_claimed_once_by_the_domain() {
    let mut dns = Dns::new([8, 13, 13]);
    to_contract(&mut dns);
    let t = T::new(&dns);
    let n = t.c().hold(&t.payer, &t.domain, &t.token, &100, &(NOW + DAY), &Bytes::new(&t.env));
    assert_eq!((n, t.balance(&t.payer), t.balance(&t.id)), (1, 900, 100));
    t.announce(&dns);
    t.at(NOW + HOUR);
    dns.window.from = NOW;
    let links = dns.links(&t.env);
    let to = t.c().claim(&t.payer, &n, &links);
    assert_eq!((t.balance(&to), t.balance(&t.id)), (100, 0));
    assert_eq!(refusal(t.c().try_claim(&t.payer, &n, &links)), Some(Error::NotFound));
    t.env.ledger().set_timestamp(NOW + 2 * DAY);
    assert_eq!(refusal(t.c().try_refund(&t.payer, &n)), Some(Error::NotFound));
}

#[test]
fn another_domain_cannot_claim_held_money() {
    let dns = Dns::new([8, 13, 13]);
    let t = T::new(&dns);
    let bank = Bytes::from_slice(&t.env, &wire("bank.com"));
    let n = t.c().hold(&t.payer, &bank, &t.token, &100, &(NOW + DAY), &Bytes::new(&t.env));
    assert_eq!(refusal(t.c().try_claim(&t.payer, &n, &dns.links(&t.env))), Some(Error::WrongDomain));
    assert_eq!(t.balance(&t.id), 100);
}

#[test]
fn unclaimed_money_returns_at_the_deadline_and_not_before() {
    let mut dns = Dns::new([8, 13, 13]);
    to_contract(&mut dns);
    let t = T::new(&dns);
    let deadline = NOW + DAY;
    let n = t.c().hold(&t.payer, &t.domain, &t.token, &100, &deadline, &Bytes::new(&t.env));
    t.env.ledger().set_timestamp(deadline - 1);
    assert_eq!(refusal(t.c().try_refund(&t.payer, &n)), Some(Error::TooEarly));
    t.env.ledger().set_timestamp(deadline);
    assert_eq!(refusal(t.c().try_claim(&t.payer, &n, &dns.links(&t.env))), Some(Error::DeadlinePassed));
    t.c().refund(&t.payer, &n);
    assert_eq!((t.balance(&t.payer), t.balance(&t.id)), (1_000, 0));
    assert_eq!(refusal(t.c().try_refund(&t.payer, &n)), Some(Error::NotFound));
}

#[test]
fn bad_amounts_and_deadlines_are_refused() {
    let dns = Dns::new([8, 13, 13]);
    let t = T::new(&dns);
    let hold = |amount: i128, deadline: u64| t.c().try_hold(&t.payer, &t.domain, &t.token, &amount, &deadline, &Bytes::new(&t.env));
    assert_eq!(refusal(hold(0, NOW + DAY)), Some(Error::BadAmount));
    assert_eq!(refusal(hold(-5, NOW + DAY)), Some(Error::BadAmount));
    assert_eq!(refusal(hold(5, NOW - 1)), Some(Error::BadDeadline));
    assert_eq!(refusal(hold(5, NOW + HOUR + MIN_EXTRA - 1)), Some(Error::BadDeadline));
    assert_eq!(refusal(hold(5, NOW + MAX_WAIT + 1)), Some(Error::BadDeadline));
    assert_eq!(refusal(t.c().try_pay(&t.payer, &t.domain, &t.token, &0, &t.payer, &Bytes::new(&t.env), &vec![&t.env])), Some(Error::BadAmount));
}

// ---------- order numbers and people ----------

#[test]
fn an_order_number_is_kept_with_waiting_money_and_has_a_limit() {
    let t = T::new(&Dns::new([8, 13, 13]));
    let order = Bytes::from_slice(&t.env, b"A-1042");
    let n = t.c().hold(&t.payer, &t.domain, &t.token, &100, &(NOW + DAY), &order);
    assert_eq!(t.c().waiting(&t.payer, &n).unwrap().order, order);
    let long = Bytes::from_slice(&t.env, &[b'9'; 65]);
    let r = t.c().try_hold(&t.payer, &t.domain, &t.token, &100, &(NOW + DAY), &long);
    assert_eq!(refusal(r), Some(Error::BadOrder));
}

#[test]
fn a_person_at_a_domain_has_their_own_address() {
    let mut dns = Dns::new([8, 13, 13]);
    to_contract(&mut dns);
    dns.owner = "alice._loaf.shop.com".into();
    let mut t = T::new(&dns);
    let links = dns.links(&t.env);
    let named = |n: &str| Bytes::from_slice(&t.env, &wire(n));
    let (alice, bob, shop) = (named("alice._loaf.shop.com"), named("bob._loaf.shop.com"), named("shop.com"));
    // Alice's record pays Alice, never Bob or the shop.
    for other in [bob, shop.clone()] {
        t.domain = other;
        t.refused(&links, Some(Error::WrongDomain));
    }
    t.domain = alice.clone();
    assert!(t.pay(&links).is_ok());
    assert!(t.c().record(&alice).is_some());
    assert!(t.c().record(&shop).is_none());

    // The shop's own record does not pay Alice.
    let mut dns = Dns::new([8, 13, 13]);
    to_contract(&mut dns);
    let mut t = T::new(&dns);
    t.domain = Bytes::from_slice(&t.env, &wire("alice._loaf.shop.com"));
    t.refused(&dns.links(&t.env), Some(Error::WrongDomain));
}

// ---------- real domains ----------

/// Chains saved from live DNS, checked against the digests IANA publishes.
#[test]
fn real_domains_verify_against_the_iana_root() {
    let roots: V<V<u8>> = [
        "E06D44B80B8F1D39A95C0B0D7C65D08458E880409BBC683457104237C7F8EC8D", // KSK-2017
        "683D2D0ACB8C9B712A1948B27F741219298D0A450D612C483AF444A4C0FB2B16", // KSK-2024
    ]
    .iter()
    .map(|h| hex::decode(h).unwrap())
    .collect();
    let all: serde_json::Value = serde_json::from_str(include_str!("../fixtures/live-chains.json")).unwrap();
    let all = all.as_object().unwrap();
    assert!(all.len() >= 5);
    for (domain, chain) in all {
        let t = T::with_roots(&roots);
        t.env.ledger().set_timestamp(chain["at"].as_u64().unwrap());
        let mut links = Vec::new(&t.env);
        for l in chain["links"].as_array().unwrap() {
            let f = |k: &str| Bytes::from_slice(&t.env, &hex::decode(l[k].as_str().unwrap()).unwrap());
            links.push_back(Link { ksk: f("ksk"), keys: f("keys"), keys_sig: f("keys_sig"), zsk: f("zsk"), next: f("next"), next_sig: f("next_sig") });
        }
        let proven = t.c().prove(&links);
        assert_eq!(proven.owner, Bytes::from_slice(&t.env, &wire(domain)));
        assert!(!proven.records.is_empty());
        t.env.ledger().set_timestamp(proven.expires + 1);
        assert_eq!(refusal(t.c().try_prove(&links)), Some(Error::SignatureExpired));
    }
}
