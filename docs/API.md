# Loaf API

Runs with `npm start` (copy `.env.example` to `.env` first). JSON in, JSON out. Amounts are strings, times are Unix seconds.

The server never holds money and never sees a payer's key. It builds a transaction; the payer's wallet signs it.

## Paying from the browser

1. `GET /domains/shop.com` and act on `status`.
2. `POST /payments` with `mode: "pay"`, or `mode: "hold"` if the domain cannot be paid yet.
3. Call `assertPayment(xdr, {...})` from `lib/loaf.mjs` **before signing**. It throws unless the transaction is exactly what the person typed.
4. Sign with the wallet, then `POST /transactions`.
5. If the answer is `unknown`, send the same signed payment again. It cannot be charged twice.

### Passkey wallets (`C...`)

The steps are the same, but `POST /payments` returns `approval` instead of `xdr`, and Loaf pays the network fee.

1. Call `assertApproval(approval, {...})` before signing, with `to` set to the address shown to the payer.
2. Have the wallet sign `approvalPayload(approval, passphrase)`. A wallet that signs Stellar authorization entries can take `approval` directly.
3. If the wallet returns only a signature value, add it with `signApproval(approval, value)`.
4. `POST /transactions` with `{ "approval": "<signed>" }`. An approval lasts about 8 minutes.

## Domains

`GET /domains/:name`

| status | Meaning | Also returned |
|---|---|---|
| `ready` | Can be paid now | `address`, `signedBy`, `signedAt`, `expiresAt`, `firstTime` |
| `changed` | The address changed recently. Direct payment is paused, money can wait | `address`, `previousAddress`, `readyAt` |
| `no-record` | Signed, but no payment record | |
| `unsigned` | DNSSEC is off. Never paid directly | `enableDnssec: { provider, step, url }` |
| `not-registered` | The domain does not exist. Cannot be paid or held for | |
| `stale-record` | DNS is still serving an older record than the one the contract has seen. Try again in a few minutes | |
| `ambiguous-record`, `bad-record`, `wildcard`, `algorithm`, `expired`, `bad-proof` | The record cannot be used | |

`warnings` lists reasons to look twice (`lookalike`, `special-letters`, `new-domain`, `expires`), each with a `message`. `registrationEnds` is the registry's expiry date, or null: some endings, such as `.io` and `.co`, do not publish one.

Every status except `ready` has a `message` to show. `recordName` is always present. The record is a TXT with the value `v=loaf1 addr=G...` or `v=loaf1 addr=C...`.

If DNS cannot be read the answer is HTTP 502 `dns-down`, never `unsigned`.

A name can be a website (`shop.com`) or a person at one (`alice@shop.com`, whose record sits at `alice._loaf.shop.com`). Everything below takes either.

`ready` also returns `settled` and, once the address is on record, `readyAt`.

`GET /domains/:name/payments` lists payments to a domain, newest first.

`GET /domains/:name/verify/:address` answers whether a website really publishes an address: `{ match, safe, status, settled, warnings }`. `safe` is true only if it matches, can be paid now, has settled and has no warnings.

`POST /domains/:name/announce` puts a new address on record, which starts its settling time. The owner's page calls it. It needs no signature, because the contract reads the address from DNS.

`GET /unclaimed` lists websites with money waiting: `{ domains: [{ domain, waiting, payments, nextReturn }] }`.

## Orders

Add `"order": "A-1042"` to `POST /payments` (up to 64 letters, numbers, spaces and `. _ # : + -`), and pass the same `order` to `assertPayment` or `assertApproval`. The payer signs it and the contract stores it.

`GET /domains/:name/orders/:order` returns `{ received, waiting, payments }`, with totals per currency. The payer chooses the amount, so compare `received` with your price before you ship. `waiting` money is not yours yet.

A link fills in the payment page: `/app?to=shop.com&amount=5&token=USDC&order=A-1042`. `button.js` makes the same link as a button from `data-to`, `data-amount`, `data-token`, `data-order` and `data-label`.

## Payments

`POST /payments`

```json
{ "mode": "hold", "from": "G...", "domain": "shop.com", "token": "XLM", "amount": "1.5", "waitSeconds": 604800 }
```

`token` is `XLM` or `USDC`. `waitSeconds` is for `hold` only, from `settleSeconds` + 600 up to 2591400 (just under 30 days). If the domain has warnings the answer is 409 `confirm` with the `warnings`; ask the payer, then send `"confirm": true`. `from` is a `G...` account or a `C...` smart wallet. Returns `{ mode, xdr or approval, from, domain, token, amount, to, deadline, order }`.

`POST /transactions` with `{ "xdr": "<signed>" }` or `{ "approval": "<signed>" }` returns `{ hash, status, explorer }`, where status is `success` or `unknown`, plus `to` for a payment or `number` for a hold.

`GET /payments/:from/:number` returns one held payment. `GET /accounts/:address/payments` lists everything an account sent. `GET /activity` returns the latest 20.

A payment looks like this:

```json
{ "kind": "held", "domain": "shop.com", "from": "G...", "number": 1, "token": "XLM", "amount": "1.5",
  "status": "waiting", "to": null, "deadline": 1798205600, "createdAt": 1798202000, "createdTx": "...",
  "settledAt": null, "settledTx": null, "problem": null, "order": "A-1042", "release": null }
```

`status` is `paid`, `waiting`, `claimed` or `refunded`. `problem` explains why an automatic delivery has not worked yet.

## Changed addresses

A new address must stay published for `settleSeconds` (see `GET /config`), and be signed again after that, before it can collect waiting money. If it replaced another address, it cannot be paid directly until then either. Putting the previous settled address back works at once. The contract enforces this, not the server.

While a payment waits, `release` says who can collect it and from when: `{ to, readyAt, changed }`.

## Claims, refunds and taking money back

`POST /payments/:from/:number/cancel` returns an `xdr` or `approval` for the sender to sign, then `POST /transactions` sends it. Check it first with `assertCancel`. It works until the money is collected.

Collecting and refunding happen by themselves: the server checks waiting domains (every minute at first, up to every 16 minutes for quiet ones) and refunds after the deadline.

To do it immediately: `POST /payments/:from/:number/claim` or `/refund`. No signature is needed, because the contract decides where the money goes. A claim made too early returns `status: "settling"` with `readyAt`.

## Practice shops

Only when the server has `DEMO_KEYS`. These use a separate contract and a practice DNS, never the public one.

`POST /demo/shops` lends a shop for 6 minutes: `{ id, shop, owner, thief, contract, price, settleSeconds, until }`. `POST /demo/shops/:id/steal`, `/pay` and `/restore` each send a real testnet transaction. A payment the contract blocks returns `{ paid: false, refused: "changed", message }`.

## Other

`GET /config` returns network, contract and token addresses. `GET /health` returns `ok`, ledger progress and the relayer's balance.

## Errors

`{ "error": { "code": "low-balance", "message": "There is not enough money in the sending account." } }`

`message` is written to be shown. 400 bad input, 404 not found, 409 cannot be done now, 413 too large, 429 slow down, 502 DNS or Stellar did not answer. A 409 about a domain also includes the `domain` object.

Limits per minute and address: 60 lookups or prepared payments, 20 submissions, claims or refunds. Loaf covers fees for at most 120 smart wallet payments an hour. Browser access needs the site listed in `ALLOWED_ORIGINS`.
