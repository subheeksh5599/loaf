//! RSA PKCS#1 v1.5 / SHA-256 verification for DNSKEY algorithm 8.
//! Exponent 65537 only, 1024 to 2048 bit moduli.

const MAX: usize = 64;

/// SHA-256 DigestInfo prefix (RFC 8017, section 9.2).
const DIGEST_INFO: [u8; 19] = [
    0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01, 0x05, 0x00, 0x04, 0x20,
];

fn geq(a: &[u32], b: &[u32]) -> bool {
    for i in (0..a.len()).rev() {
        if a[i] != b[i] {
            return a[i] > b[i];
        }
    }
    true
}

fn sub(a: &mut [u32], b: &[u32]) {
    let mut borrow = 0i64;
    for i in 0..a.len() {
        let t = a[i] as i64 - b[i] as i64 + borrow;
        a[i] = t as u32;
        borrow = t >> 32;
    }
}

/// Montgomery product a*b/R mod n.
fn mont(a: &[u32], b: &[u32], n: &[u32], n_inv: u32, out: &mut [u32]) {
    let k = n.len();
    let mut t = [0u32; MAX + 2];
    for i in 0..k {
        let mut c = 0u64;
        for j in 0..k {
            let x = t[j] as u64 + a[i] as u64 * b[j] as u64 + c;
            t[j] = x as u32;
            c = x >> 32;
        }
        let x = t[k] as u64 + c;
        t[k] = x as u32;
        t[k + 1] = (x >> 32) as u32;

        let m = t[0].wrapping_mul(n_inv) as u64;
        let mut c = (t[0] as u64 + m * n[0] as u64) >> 32;
        for j in 1..k {
            let x = t[j] as u64 + m * n[j] as u64 + c;
            t[j - 1] = x as u32;
            c = x >> 32;
        }
        let x = t[k] as u64 + c;
        t[k - 1] = x as u32;
        t[k] = t[k + 1] + (x >> 32) as u32;
    }
    out[..k].copy_from_slice(&t[..k]);
    if t[k] != 0 || geq(&out[..k], n) {
        sub(&mut out[..k], n);
    }
}

fn load(bytes: &[u8], out: &mut [u32; MAX]) {
    let k = bytes.len() / 4;
    for i in 0..k {
        let p = bytes.len() - 4 * (i + 1);
        out[i] = u32::from_be_bytes([bytes[p], bytes[p + 1], bytes[p + 2], bytes[p + 3]]);
    }
}

/// `key` is the RFC 3110 public key field: exponent length, exponent, modulus.
pub fn verify(key: &[u8], sig: &[u8], hash: &[u8; 32]) -> bool {
    let exponent: [u8; 4] = [3, 1, 0, 1];
    if key.len() < 4 || key[..4] != exponent[..] {
        return false;
    }
    let modulus = &key[4..];
    let len = modulus.len();
    let size_ok = (128..=256).contains(&len) && len % 4 == 0 && len == sig.len();
    if !size_ok {
        return false;
    }
    // Full-width odd modulus: needed by the reduction below.
    if modulus[0] < 0x80 || modulus[len - 1] % 2 == 0 {
        return false;
    }

    let k = len / 4;
    let mut n = [0u32; MAX];
    let mut s = [0u32; MAX];
    load(modulus, &mut n);
    load(sig, &mut s);
    let n = &n[..k];
    if geq(&s[..k], n) {
        return false;
    }

    let mut inv = 1u32;
    for _ in 0..5 {
        inv = inv.wrapping_mul(2u32.wrapping_sub(n[0].wrapping_mul(inv)));
    }
    let n_inv = inv.wrapping_neg();

    // R mod n, doubled 32k times, is R^2 mod n.
    let mut r2 = [0u32; MAX];
    sub(&mut r2[..k], n);
    for _ in 0..32 * k {
        let mut carry = 0u32;
        for limb in r2[..k].iter_mut() {
            let v = *limb;
            *limb = (v << 1) | carry;
            carry = v >> 31;
        }
        if carry != 0 || geq(&r2[..k], n) {
            sub(&mut r2[..k], n);
        }
    }

    // s^65537 = (s^(2^16)) * s
    let mut x = [0u32; MAX];
    mont(&s[..k], &r2[..k], n, n_inv, &mut x);
    for _ in 0..16 {
        let y = x;
        mont(&y[..k], &y[..k], n, n_inv, &mut x);
    }
    let y = x;
    mont(&y[..k], &s[..k], n, n_inv, &mut x);

    let mut em = [0u8; 256];
    for i in 0..k {
        let p = len - 4 * (i + 1);
        em[p..p + 4].copy_from_slice(&x[i].to_be_bytes());
    }
    em[0] == 0
        && em[1] == 1
        && em[2..len - 52].iter().all(|b| *b == 0xff)
        && em[len - 52] == 0
        && em[len - 51..len - 32] == DIGEST_INFO
        && em[len - 32..len] == hash[..]
}
