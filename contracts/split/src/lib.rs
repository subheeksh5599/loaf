#![no_std]
//! Splits one payment between several websites. An example of building on Loaf: this contract knows
//! nothing about DNS, it only asks Loaf who a name belongs to.

use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, panic_with_error, token::TokenClient, Address,
    Bytes, Env, Vec,
};

/// The one Loaf function another contract needs.
#[contractclient(name = "LoafClient")]
pub trait Loaf {
    /// The settled address of a name, or nothing if it has none or its signatures have run out.
    fn resolve(env: Env, domain: Bytes) -> Option<Address>;
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Share {
    /// Lowercase DNS wire form.
    pub domain: Bytes,
    pub amount: i128,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// A website has no settled address. Nobody is paid.
    NotPayable = 1,
    BadShares = 2,
}

#[contracttype]
enum Key {
    Loaf,
}

#[contract]
pub struct Split;

#[contractimpl]
impl Split {
    pub fn __constructor(env: Env, loaf: Address) {
        env.storage().instance().set(&Key::Loaf, &loaf);
    }

    /// Pays every website its share, or nobody. Returns the addresses paid.
    pub fn split(env: Env, from: Address, token: Address, shares: Vec<Share>) -> Vec<Address> {
        from.require_auth();
        if shares.is_empty() || shares.len() > 10 {
            panic_with_error!(&env, Error::BadShares)
        }
        let loaf = LoafClient::new(&env, &env.storage().instance().get(&Key::Loaf).unwrap());
        let token = TokenClient::new(&env, &token);
        let mut paid = Vec::new(&env);
        for share in shares.iter() {
            if share.amount <= 0 {
                panic_with_error!(&env, Error::BadShares)
            }
            let Some(to) = loaf.resolve(&share.domain) else { panic_with_error!(&env, Error::NotPayable) };
            token.transfer(&from, &to, &share.amount);
            paid.push_back(to);
        }
        paid
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{testutils::Address as _, token::StellarAssetClient, vec};

    /// Stands in for Loaf: only names stored here are settled.
    #[contract]
    struct Names;
    #[contractimpl]
    impl Names {
        pub fn set(env: Env, domain: Bytes, address: Address) {
            env.storage().instance().set(&domain, &address);
        }
        pub fn resolve(env: Env, domain: Bytes) -> Option<Address> {
            env.storage().instance().get(&domain)
        }
    }

    #[test]
    fn everyone_is_paid_or_nobody_is() {
        let env = Env::default();
        env.mock_all_auths();
        let names = env.register(Names, ());
        let id = env.register(Split, (&names,));
        let split = SplitClient::new(&env, &id);
        let token = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
        let [payer, a, b] = [(); 3].map(|_| Address::generate(&env));
        StellarAssetClient::new(&env, &token).mint(&payer, &100);
        let name = |s: &[u8]| Bytes::from_slice(&env, s);
        let (one, two) = (name(b"\x01a\x04test\x00"), name(b"\x01b\x04test\x00"));
        let shares = vec![&env, Share { domain: one.clone(), amount: 30 }, Share { domain: two.clone(), amount: 20 }];
        let balance = |who: &Address| TokenClient::new(&env, &token).balance(who);

        NamesClient::new(&env, &names).set(&one, &a);
        assert_eq!(split.try_split(&payer, &token, &shares), Err(Ok(Error::NotPayable.into())));
        assert_eq!((balance(&payer), balance(&a)), (100, 0), "one unpayable name stops all of it");

        NamesClient::new(&env, &names).set(&two, &b);
        assert_eq!(split.split(&payer, &token, &shares), vec![&env, a.clone(), b.clone()]);
        assert_eq!((balance(&payer), balance(&a), balance(&b)), (50, 30, 20));

        let bad = vec![&env, Share { domain: one, amount: 0 }];
        assert!(split.try_split(&payer, &token, &bad).is_err());
    }
}
