<div align="center">

# LOAF

### Pay a website by its name. If someone steals the domain, they still don't get paid.

[![CI](https://github.com/subheeksh5599/loaf/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/subheeksh5599/loaf/actions/workflows/ci.yml)
![Tests](https://img.shields.io/badge/tests-60%20passing-17693a)
![Network](https://img.shields.io/badge/network-Stellar%20testnet-22170f)
[![License: MIT](https://img.shields.io/badge/license-MIT-ffd95a)](LICENSE)

[![Watch the demo](https://img.shields.io/badge/watch-the%20demo%201%3A38-ffd95a)](https://youtu.be/6eboJjsPm7s)
[![Open the app](https://img.shields.io/badge/open-loafpay.vercel.app-a34a14)](https://loafpay.vercel.app)
[![Steal a shop](https://img.shields.io/badge/try-steal%20a%20shop-a8201a)](https://loafpay.vercel.app/app/steal)
[![API](https://img.shields.io/badge/docs-API-22170f)](docs/API.md)

</div>

Loaf lets you type `shop.com` instead of a 56-character Stellar address. The shop's owner publishes their address in the domain's DNS, signed with DNSSEC. A Soroban contract checks that signature itself, all the way up to the internet's root key, and only then moves the money. Loaf's server can't choose who gets paid.

```
the name you typed  =  the domain that signed the record  =  the address that gets the money
```

## Demo

[![Watch the demo: a stolen shop is refused payment](web/public/shots/film.jpg)](https://youtu.be/6eboJjsPm7s)

[Watch it on YouTube](https://youtu.be/6eboJjsPm7s). 98 seconds, recorded on the live site as timed captures. The voice is synthetic. The stolen shop is a practice one, because we can't break into a real domain.

## Try it in three minutes

You don't need a wallet. The app gives you a free test account.

| Step | Where | What you should see |
|---|---|---|
| 1. Open a practice shop and press **Break in and change the address** | [Steal a shop](https://loafpay.vercel.app/app/steal) | The contract records the change |
| 2. Press **Pay 0.1 XLM as a customer** | Same page | "Payment refused. You got nothing." |
| 3. Press **Let the owner take it back**, then pay again | Same page | The owner is paid straight away |
| 4. Write a thief's address into circle.com's real record and submit it | [Fake a record](https://loafpay.vercel.app/app/fake) | "Refused. The signature doesn't match this text." |
| 5. Leave 1.5 XLM for `dorahacks.io`, then take it back | [Pay](https://loafpay.vercel.app/app?to=dorahacks.io) | Two real transactions, both linked |

## Live status

Everything runs on Stellar **testnet**.

| Surface | Status | Evidence |
|---|---|---|
| Website | Live | [loafpay.vercel.app](https://loafpay.vercel.app) |
| Public contract | Live, trusts only the internet's DNS root | [`CD5ACK…L63Y`](https://stellar.expert/explorer/testnet/contract/CD5ACKTOTY6JY2EO7E227YR4BNOEAXXGQWNGGXX65JUDDFCKSNDXL63Y) |
| Real domains | 7 signed domains verified on the live contract, and a forged copy of each refused | [`testnet-run.json`](deployments/testnet-run.json) |
| Practice shops | Live, on a separate contract with our own practice DNS | [`CDK2KR…I44A`](https://stellar.expert/explorer/testnet/contract/CDK2KRRJNJB4VWXKDVLHRIZCNOMLOFI2TD6QDIB7PVWMVINYGYETI44A) |
| Every payment path | Run on testnet with a private test DNS | [`e2e-test-root.json`](deployments/e2e-test-root.json) |
| A direct payment to a real public domain | **Not done yet.** No public domain has published a Loaf record | |
| Security audit | **None** | |

## Table of contents

- [Demo](#demo)
- [The problem](#the-problem)
- [How it works](#how-it-works)
- [When a domain is stolen](#when-a-domain-is-stolen)
- [For shops](#for-shops)
- [For other contracts](#for-other-contracts)
- [Architecture](#architecture)
- [Where each rule is enforced](#where-each-rule-is-enforced)
- [Attack and test](#attack-and-test)
- [Things that were harder than they looked](#things-that-were-harder-than-they-looked)
- [Limitations](#limitations)
- [Run it](#run-it)
- [Tests](#tests)
- [Project layout](#project-layout)
- [License](#license)

## The problem

Nobody can read a Stellar address, so people copy them and check a few characters at each end. Scammers plant lookalike addresses in wallet histories and wait. On Ethereum, [Bitquery counted](https://bitquery.io/investigations/address-poisoning-ethereum) 1,635 people who lost $76.1 million this way in the twelve months to July 2026.

Businesses already have a name people recognise: their website. DNSSEC lets the owner of that name sign what it says. Loaf puts the check on chain, so a wallet, a server or a DNS resolver can't swap the address on the way.

## How it works

The owner adds one TXT record:

```
_loaf.shop.com          v=loaf1 addr=G...     (or a C... smart wallet)
alice._loaf.shop.com    v=loaf1 addr=G...     paid as alice@shop.com
```

```mermaid
sequenceDiagram
    participant P as Payer
    participant S as Loaf server
    participant D as DNS
    participant C as Loaf contract
    P->>S: Pay shop.com
    S->>D: Fetch the record and every signature up to the root
    S-->>P: Unsigned transaction with the proof and the address
    P->>P: Check it matches what was typed, then sign
    P->>C: Submit
    C->>C: Check root key, each zone, dates, name and address
    C->>C: Has this address changed recently?
    C-->>P: Pay the address, or refuse
```

If the website hasn't joined, the money can wait in the contract for up to 30 days. It goes to the owner once their address has settled. The sender can take it back until then, and it returns by itself at the deadline.

The contract supports the three signature types domains use most: RSA (8), P-256 (13) and Ed25519 (15). It accepts both current root keys, from 2017 and 2024. Checking a real domain takes 24–37% of one transaction's compute limit.

Domains without DNSSEC are refused. The site shows the owner how to turn it on at their provider.

## When a domain is stolen

A valid signature proves who controls a domain **now**, and a thief can get one. So the contract remembers.

| What happens | What the contract does |
|---|---|
| A known domain shows a new address | Direct payments stop |
| The new address stays published for the settling time and is signed again afterwards | It settles, and payments resume |
| The owner puts the last settled address back | It works at once |
| Someone replays an old signature for another address | Refused |
| A brand new address tries to collect waiting money | Refused until it settles |

The settling time is 10 minutes on testnet so you can watch it work. It is set when the contract is deployed. For real money it should be days.

## For shops

Make a link or a button on the [Get paid](https://loafpay.vercel.app/app/get-paid) page:

```html
<script src="https://loafpay.vercel.app/button.js"
  data-to="yourshop.com" data-amount="5" data-token="USDC" data-order="A-1042"></script>
```

The order number is part of what the customer signs, and it is stored on chain with the payment. To check an order:

```bash
curl https://loafpay.vercel.app/api/domains/yourshop.com/orders/A-1042
```

Compare `received` with your price before shipping, because the customer can change the amount. The full API is in [`docs/API.md`](docs/API.md).

## For other contracts

Another contract needs one function, `resolve`. It returns an address only if that address has settled and its signatures are still valid.

[`contracts/split`](contracts/split/src/lib.rs) is a working example. It splits one payment between several websites, and pays nobody if one of them can't be paid. It ran on testnet against Loaf: [transaction](https://stellar.expert/explorer/testnet/tx/5dd2b9a3b27e3314a8c07bc912a47fd72bb7807c40e8c8afee1cdf636639f141).

## Architecture

```mermaid
flowchart TB
  subgraph Browser
    direction LR
    UI["web/<br/>pages"] --> CHECK["lib/loaf.mjs<br/>checks before signing"]
  end
  subgraph Server
    direction LR
    API["server/app.mjs<br/>API"] --> KEEP["server/keeper.mjs<br/>collects and refunds"]
    API --> DNSLIB["lib/dns.mjs<br/>builds proofs"]
  end
  subgraph Stellar
    direction LR
    LOAF["contracts/loaf<br/>verifies and pays"]
    SPLIT["contracts/split<br/>example"] --> LOAF
  end
  UI --> API
  CHECK -->|signed by the payer| LOAF
  KEEP -->|proofs, never payer keys| LOAF
  DNSLIB --> DNS["Public DNS"]
```

The server fetches proofs, prepares transactions, and pays the fees for collecting and refunding. It never holds money or sees a payer's key. If it disappears, anyone can still submit a proof or a refund to the contract.

## Where each rule is enforced

| Rule | Where | Test |
|---|---|---|
| Only the domain's signed address is paid | `contracts/loaf/src/dnssec.rs` | `every_flipped_byte_is_refused` |
| The payer signs the address and order number they saw | `contracts/loaf/src/lib.rs` | `payer_must_sign_the_domain_token_amount_and_address` |
| A changed address must settle | `contracts/loaf/src/lib.rs` | `a_changed_address_cannot_be_paid_until_it_settles` |
| Waiting money goes only to a settled address | `contracts/loaf/src/lib.rs` | `waiting_money_is_not_collected_by_an_address_that_just_appeared` |
| Only the sender can cancel | `contracts/loaf/src/lib.rs` | `the_sender_can_take_waiting_money_back` |
| Lookalike and very new domains need confirming | `server/app.mjs`, not the contract | `risky names need the payer to confirm` |

## Attack and test

| Attack | Result | Test |
|---|---|---|
| Change any byte of a proof | Refused | `every_flipped_byte_is_refused` |
| Use one domain's proof for another | Refused | `a_real_proof_for_another_domain_is_refused` |
| Let a zone sign for names outside it | Refused | `a_zone_cannot_speak_for_names_outside_it` |
| Reuse an expired or future signature | Refused | `signature_times_are_enforced_at_both_edges` |
| Replay an old address | Refused | `an_older_record_cannot_replace_a_newer_one` |
| Control the domain briefly, then replay the signature | Never settles | `waiting_money_is_not_collected_by_an_address_that_just_appeared` |
| Get paid as `alice@shop.com` with the shop's record | Refused | `a_person_at_a_domain_has_their_own_address` |
| Swap the order number after signing | Refused | `payer_must_sign_the_domain_token_amount_and_address` |

## Things that were harder than they looked

- **RSA on Soroban.** The DNS root signs with RSA, and Soroban has no RSA function. [`rsa.rs`](contracts/loaf/src/rsa.rs) does it in 138 lines, small enough to leave room for the rest of the chain.
- **Two customers at once.** Some DNS providers sign again on every request. An early version refused a customer whose proof was a few seconds older than the previous customer's. Now an older signature is fine for the same address and useless for a different one: [the case on testnet](https://stellar.expert/explorer/testnet/tx/893a7028ca816d3bb8b6b6ce0bb191750d61ca82a1fab279cdd1bd712e6baffa).
- **Rent.** Keeping a contract alive on Stellar costs money, and one unlucky payer could have been charged for all of it. The server pays it now.
- **A resent transaction.** Stellar can answer "try again" for a payment that already went through. The server looks it up first, so nobody pays twice.

## Limitations

- A thief who keeps control past the settling time gets paid.
- The first time Loaf sees a domain it has no older address to compare. The app says so before you pay.
- Domains must use DNSSEC. Many large ones don't, including stellar.org.
- Lookalike and registration warnings come from the server. Some endings, such as `.io` and `.co`, don't publish registration dates.
- The root keys are fixed in the contract, so nobody can swap them. A future root key change needs a new contract.
- A real wallet has been tried by hand by the author, but there is no recorded payment from it here. Real passkeys have not been tried. The automated run uses a test key and a simulated passkey.
- There are no outside users yet, and no audit. Don't use it with real money.

## Run it

You need Node 22+. The contracts also need Rust and the [Stellar CLI](https://developers.stellar.org/docs/tools/cli).

```bash
npm ci
npm test
cargo test
```

To run the website against the public backend:

```bash
BACKEND_URL=https://loafpay.vercel.app/api npm run dev
```

To deploy your own contract and run every payment path on testnet:

```bash
stellar keys generate loaf-deployer --network testnet --fund
stellar contract build
./scripts/deploy-testnet.sh
node scripts/e2e.mjs
```

The last command uses its own contract and a private test DNS. It takes a few minutes.

To run the server, copy [`.env.example`](.env.example) to `.env`, set `RELAYER_SECRET` to a funded testnet key, and use `npm start`. For the steal-a-shop page, run `node scripts/demo-setup.mjs` first and set `DEMO_KEYS=.demo-keys.json`. A systemd service is in [`deploy/`](deploy/loaf.service).

## Tests

| Suite | Tests |
|---|---|
| `contracts/loaf` | 27 |
| `contracts/split` | 1 |
| Server and shared code | 32 |
| **Total** | **60** |

`scripts/e2e.mjs` is separate, because it sends real testnet transactions. Its last run is in [`e2e-test-root.json`](deployments/e2e-test-root.json): [an order](https://stellar.expert/explorer/testnet/tx/78e37c01d9892b90495e43c925a3e43aadd55176a88a5bc1a5cbf26e0b4919ae), [USDC](https://stellar.expert/explorer/testnet/tx/b691f3c39c3a231de22706c29329d9f2654310b06c3de21848806b195989b661), [a person at a domain](https://stellar.expert/explorer/testnet/tx/c215802dadcb366fdf4a1a502a13860bcc47b00fd0bacff6a8948a33b94a5b89), [a passkey wallet](https://stellar.expert/explorer/testnet/tx/56bbf1b5ef18618f9bd69bcb5238aa916a22711209052884ad2557a0db587f28), [a stolen shop](https://stellar.expert/explorer/testnet/tx/a43042c1fd69c063620a5fad6dd4488c963cb4ce44f2844fa5d1bb6593f49a52), [its owner paid after recovering it](https://stellar.expert/explorer/testnet/tx/a0f9f6186baf432010ed092677489d585e0c7f49869d917b19e9a3542c06f8b4), [waiting money collected](https://stellar.expert/explorer/testnet/tx/5caad73250d162aa0b624aab9f96a79e0760b3091ff5bf7a1ec44ec79e0201c8) and [returned](https://stellar.expert/explorer/testnet/tx/14c91a492bd523ff80539f8ede316fab35908fe21bf5b586c23fbcf2cc388d44).

## Project layout

```
contracts/loaf         the contract: DNSSEC, RSA, payments, settling
contracts/split        example contract built on Loaf
contracts/test-wallet  passkey wallet used only in tests
lib/                   proofs, transactions and checks, shared by browser and server
server/                API, background collector, lookalike and registration checks
demo/                  practice DNS and the steal-a-shop page's backend
web/                   website
scripts/               deploy and testnet runs
deploy/                systemd service
deployments/           addresses and recorded runs
docs/API.md            HTTP API
```

## License

[MIT](LICENSE)
