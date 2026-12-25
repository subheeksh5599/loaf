#![no_std]
//! TEST ONLY. The smallest smart wallet a passkey can control, used by the end-to-end run.
//! It checks the challenge and the signature, not the website or the user-present flag.
//! Do not keep money in it.

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    symbol_short, Bytes, BytesN, Env, Vec,
};

#[contract]
pub struct TestWallet;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    WrongChallenge = 1,
}

#[contracttype]
#[derive(Clone)]
pub struct Passkey {
    pub authenticator_data: Bytes,
    pub client_data_json: Bytes,
    pub signature: BytesN<64>,
}

/// What every WebAuthn login starts with; the challenge follows.
const PREFIX: &[u8; 36] = b"{\"type\":\"webauthn.get\",\"challenge\":\"";
const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn base64url(input: &[u8; 32]) -> [u8; 43] {
    let mut out = [0u8; 43];
    for (i, c) in out.iter_mut().enumerate() {
        let bit = i * 6;
        let hi = input[bit / 8] as u16;
        let lo = if bit / 8 + 1 < 32 { input[bit / 8 + 1] as u16 } else { 0 };
        *c = ALPHABET[(((hi << 8 | lo) >> (10 - bit % 8)) & 63) as usize];
    }
    out
}

#[contractimpl]
impl TestWallet {
    pub fn __constructor(env: Env, key: BytesN<65>) {
        env.storage().instance().set(&symbol_short!("key"), &key);
    }
}

#[contractimpl]
impl CustomAccountInterface for TestWallet {
    type Signature = Passkey;
    type Error = Error;

    #[allow(non_snake_case)]
    fn __check_auth(env: Env, payload: Hash<32>, sig: Passkey, _contexts: Vec<Context>) -> Result<(), Error> {
        let mut expected = Bytes::from_array(&env, PREFIX);
        expected.extend_from_array(&base64url(&payload.to_array()));
        expected.push_back(b'"');
        let json = &sig.client_data_json;
        if json.len() < expected.len() || json.slice(..expected.len()) != expected {
            return Err(Error::WrongChallenge);
        }
        let mut signed = sig.authenticator_data;
        signed.append(&env.crypto().sha256(json).to_bytes().into());
        let key: BytesN<65> = env.storage().instance().get(&symbol_short!("key")).unwrap();
        env.crypto().secp256r1_verify(&key, &env.crypto().sha256(&signed), &sig.signature);
        Ok(())
    }
}
