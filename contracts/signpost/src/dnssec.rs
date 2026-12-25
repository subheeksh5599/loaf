//! Walks a DNSSEC chain from the ICANN root key to one signed record set.
//!
//! Every signed blob is the exact byte string the zone signed (RFC 4034, 3.1.8.1):
//! the RRSIG fields without the signature, then the records in canonical form.
//! Reordering or editing any record breaks the signature.

use crate::{rsa, Error};
use soroban_sdk::{contracttype, panic_with_error, Bytes, BytesN, Env, Vec};

pub const TXT: u32 = 16;
const DS: u32 = 43;
const DNSKEY: u32 = 48;
const RRSIG_FIXED: u32 = 18;
const MAX_LINKS: u32 = 8;

const RSA_SHA256: u32 = 8;
const ECDSA_P256: u32 = 13;
const ED25519: u32 = 15;

/// One zone's step in the chain. `keys` is the zone's DNSKEY set signed by `ksk`;
/// `next` is the child's DS set, or the final TXT set, signed by `zsk`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Link {
    pub ksk: Bytes,
    pub keys: Bytes,
    pub keys_sig: Bytes,
    pub zsk: Bytes,
    pub next: Bytes,
    pub next_sig: Bytes,
}

pub struct Proof {
    pub owner: Bytes,
    pub records: Vec<Bytes>,
    /// When the final record set was signed.
    pub inception: u64,
    /// When the first signature in the chain runs out.
    pub expires: u64,
}

struct RrSet {
    owner: Bytes,
    records: Vec<Bytes>,
    inception: u64,
    expiration: u64,
}

fn fail(env: &Env, error: Error) -> ! {
    panic_with_error!(env, error)
}

fn byte(env: &Env, b: &Bytes, at: u32) -> u32 {
    match b.get(at) {
        Some(v) => v as u32,
        None => fail(env, Error::Malformed),
    }
}

fn be16(env: &Env, b: &Bytes, at: u32) -> u32 {
    byte(env, b, at) << 8 | byte(env, b, at + 1)
}

fn be32(env: &Env, b: &Bytes, at: u32) -> u64 {
    (be16(env, b, at) as u64) << 16 | be16(env, b, at + 2) as u64
}

fn cut(env: &Env, b: &Bytes, from: u32, to: u32) -> Bytes {
    if from > to || to > b.len() {
        fail(env, Error::Malformed)
    }
    b.slice(from..to)
}

/// Returns the end of the uncompressed name starting at `at`, and its label count.
fn name_end(env: &Env, b: &Bytes, at: u32) -> (u32, u32) {
    let (mut p, mut labels) = (at, 0);
    loop {
        let len = byte(env, b, p);
        if len > 63 {
            fail(env, Error::Malformed)
        }
        p += 1 + len;
        if len == 0 {
            return (p, labels);
        }
        labels += 1;
    }
}

/// True when `name` is strictly below `zone`, compared label by label.
fn is_below(env: &Env, name: &Bytes, zone: &Bytes) -> bool {
    let mut p = 0;
    while name.len() - p > zone.len() {
        p += 1 + byte(env, name, p);
        if name.len() - p == zone.len() {
            return cut(env, name, p, name.len()) == *zone;
        }
        if p >= name.len() {
            return false;
        }
    }
    false
}

/// Parses a signed blob and enforces everything the signature itself does not.
fn parse(env: &Env, zone: &Bytes, signed: &Bytes, kind: u32, key: &Bytes) -> RrSet {
    if be16(env, signed, 0) != kind || byte(env, signed, 2) != byte(env, key, 3) {
        fail(env, Error::Malformed)
    }
    let sig_labels = byte(env, signed, 3);
    let ttl = be32(env, signed, 4);
    let expiration = be32(env, signed, 8);
    let inception = be32(env, signed, 12);

    let now = env.ledger().timestamp();
    if now > expiration {
        fail(env, Error::SignatureExpired)
    }
    if now < inception {
        fail(env, Error::SignatureNotYetValid)
    }

    let (signer_end, _) = name_end(env, signed, RRSIG_FIXED);
    if cut(env, signed, RRSIG_FIXED, signer_end) != *zone {
        fail(env, Error::WrongZone)
    }

    let mut p = signer_end;
    let mut owner = Bytes::new(env);
    let mut records = Vec::new(env);
    while p < signed.len() {
        let (end, labels) = name_end(env, signed, p);
        let name = cut(env, signed, p, end);
        if records.is_empty() {
            // A smaller RRSIG label count means the answer came from a wildcard.
            if labels != sig_labels {
                fail(env, Error::Wildcard)
            }
            owner = name;
        } else if name != owner {
            fail(env, Error::Malformed)
        }
        if be16(env, signed, end) != kind || be16(env, signed, end + 2) != 1 || be32(env, signed, end + 4) != ttl {
            fail(env, Error::Malformed)
        }
        let start = end + 10;
        p = start + be16(env, signed, end + 8);
        records.push_back(cut(env, signed, start, p));
    }
    if records.is_empty() {
        fail(env, Error::Malformed)
    }
    RrSet { owner, records, inception, expiration }
}

/// Zone key, protocol 3, not revoked (RFC 4034 2.1, RFC 5011 2.1).
fn check_key(env: &Env, key: &Bytes) {
    let flags = be16(env, key, 0);
    if flags & 0x0100 == 0 || flags & 0x0080 != 0 || byte(env, key, 2) != 3 {
        fail(env, Error::BadKey)
    }
}

/// n - s, big endian. The host accepts only the low-S form; DNS signers emit both.
fn low_s(sig: &mut [u8; 64]) {
    const N: [u8; 32] = [
        0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xbc, 0xe6,
        0xfa, 0xad, 0xa7, 0x17, 0x9e, 0x84, 0xf3, 0xb9, 0xca, 0xc2, 0xfc, 0x63, 0x25, 0x51,
    ];
    let mut half = [0u8; 32];
    let mut carry = 0u8;
    for i in 0..32 {
        half[i] = N[i] >> 1 | carry << 7;
        carry = N[i] & 1;
    }
    if sig[32..] > half[..] && sig[32..] < N[..] {
        let mut borrow = 0i16;
        for i in (0..32).rev() {
            let t = N[i] as i16 - sig[32 + i] as i16 + borrow;
            sig[32 + i] = t as u8;
            borrow = t >> 8;
        }
    }
}

fn check_signature(env: &Env, key: &Bytes, signed: &Bytes, sig: &Bytes) {
    let public = cut(env, key, 4, key.len());
    let (key_len, sig_len) = (public.len() as usize, sig.len() as usize);
    match byte(env, key, 3) {
        RSA_SHA256 => {
            if key_len > 260 || sig_len > 256 {
                fail(env, Error::UnsupportedAlgorithm)
            }
            let mut k = [0u8; 260];
            let mut s = [0u8; 256];
            public.copy_into_slice(&mut k[..key_len]);
            sig.copy_into_slice(&mut s[..sig_len]);
            let hash = env.crypto().sha256(signed).to_array();
            if !rsa::verify(&k[..key_len], &s[..sig_len], &hash) {
                fail(env, Error::BadSignature)
            }
        }
        ECDSA_P256 => {
            if key_len != 64 || sig_len != 64 {
                fail(env, Error::Malformed)
            }
            let mut k = [4u8; 65];
            let mut s = [0u8; 64];
            public.copy_into_slice(&mut k[1..]);
            sig.copy_into_slice(&mut s);
            low_s(&mut s);
            env.crypto().secp256r1_verify(
                &BytesN::from_array(env, &k),
                &env.crypto().sha256(signed),
                &BytesN::from_array(env, &s),
            );
        }
        ED25519 => {
            if key_len != 32 || sig_len != 64 {
                fail(env, Error::Malformed)
            }
            let mut k = [0u8; 32];
            let mut s = [0u8; 64];
            public.copy_into_slice(&mut k);
            sig.copy_into_slice(&mut s);
            env.crypto().ed25519_verify(&BytesN::from_array(env, &k), signed, &BytesN::from_array(env, &s));
        }
        _ => fail(env, Error::UnsupportedAlgorithm),
    }
}

/// Verifies `links` from the root down and returns the final TXT set.
pub fn verify(env: &Env, roots: &Vec<BytesN<32>>, links: &Vec<Link>) -> Proof {
    let count = links.len();
    if !(2..=MAX_LINKS).contains(&count) {
        fail(env, Error::Malformed)
    }
    let mut zone = Bytes::from_array(env, &[0]);
    // (algorithm, digest); the root digests are pinned, so their algorithm is not separately checked.
    let mut trusted: Vec<(u32, Bytes)> = Vec::new(env);
    for root in roots.iter() {
        trusted.push_back((RSA_SHA256, root.into()));
    }
    let mut expires = u64::MAX;

    for (i, link) in links.iter().enumerate() {
        check_key(env, &link.ksk);
        let mut preimage = zone.clone();
        preimage.append(&link.ksk);
        let digest: Bytes = env.crypto().sha256(&preimage).to_bytes().into();
        if !trusted.contains((byte(env, &link.ksk, 3), digest)) {
            fail(env, Error::UntrustedKey)
        }

        let keys = parse(env, &zone, &link.keys, DNSKEY, &link.ksk);
        if keys.owner != zone || !keys.records.contains(&link.ksk) || !keys.records.contains(&link.zsk) {
            fail(env, Error::UntrustedKey)
        }
        check_signature(env, &link.ksk, &link.keys, &link.keys_sig);

        check_key(env, &link.zsk);
        let last = i as u32 == count - 1;
        let next = parse(env, &zone, &link.next, if last { TXT } else { DS }, &link.zsk);
        // A zone may only speak for names under it. TXT may also sit at the zone's own name.
        if !(is_below(env, &next.owner, &zone) || last && next.owner == zone) {
            fail(env, Error::WrongZone)
        }
        check_signature(env, &link.zsk, &link.next, &link.next_sig);
        expires = expires.min(keys.expiration).min(next.expiration);

        if last {
            return Proof { owner: next.owner, records: next.records, inception: next.inception, expires };
        }
        trusted = Vec::new(env);
        for ds in next.records.iter() {
            // SHA-256 digests only.
            if byte(env, &ds, 3) == 2 && ds.len() == 36 {
                trusted.push_back((byte(env, &ds, 2), cut(env, &ds, 4, 36)));
            }
        }
        zone = next.owner;
    }
    fail(env, Error::Malformed)
}
