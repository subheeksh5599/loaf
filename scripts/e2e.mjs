// Full run on Stellar testnet through the real HTTP server, with real payments.
// DNS is the private one in demo/dns.mjs, so this uses its own TEST contract that trusts that root.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import * as S from "@stellar/stellar-sdk";
import { buildProof, nameWire } from "../lib/dns.mjs";
import { approvalPayload, assertApproval, assertCancel, assertPayment, calls, explain, formatAmount, NETWORKS, signApproval } from "../lib/loaf.mjs";
import { createDemo } from "../demo/shops.mjs";
import { createApp } from "../server/app.mjs";
import { createChain } from "../server/chain.mjs";
import { createKeeper } from "../server/keeper.mjs";
import { createStore } from "../server/store.mjs";
import { fakeDns } from "../demo/dns.mjs";
import { passkey } from "../test/passkey.mjs";

const network = { name: "testnet", ...NETWORKS.testnet };
// Seconds an address must stay published before it can collect. Short here; deployments/testnet.json has the public one.
const delay = 30;
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const fund = async () => {
  const k = S.Keypair.random();
  const r = await fetch(`https://friendbot.stellar.org/?addr=${k.publicKey()}`);
  assert.ok(r.ok, "friendbot refused");
  return k;
};
const dns = fakeDns(["shop.test", "silent.test"]);
const [payer, shop, shop2, relayer] = await Promise.all([fund(), fund(), fund(), fund()]);
const chain = createChain({ rpc: network.rpc, passphrase: network.passphrase, relayer: relayer.secret() });
const startLedger = await chain.latest();
const contract = execFileSync("stellar", ["contract", "deploy", "--wasm", "target/wasm32v1-none/release/loaf.wasm", "--source", "loaf-deployer", "--network", "testnet", "--", "--roots", JSON.stringify([dns.root]), "--delay", String(delay)], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
console.log("test contract", contract);

const ops = calls(contract);
const db = join(mkdtempSync(join(tmpdir(), "loaf-")), "e2e.db");
let store, keeper, app, url;
async function boot() {
  store = createStore(db);
  keeper = createKeeper({ chain, store, ops, contract, startLedger, fetcher: dns.fetcher, checkEvery: 10, delay, log: (m) => console.log("  keeper:", m) });
  app = createApp({ chain, store, keeper, ops, network, contract, fetcher: dns.fetcher, delay });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${app.address().port}`;
  keeper.start();
}
await boot();
const get = async (p, o) => (await fetch(url + p, o)).json();
const post = (p, b) => get(p, { method: "POST", body: JSON.stringify(b) });
const balance = (token, who) => chain.read(new S.Contract(network.tokens[token]).call("balance", new S.Address(who).toScVal()));
const xlm = (k) => balance("XLM", k.publicKey());
async function classic(k, ...operations) {
  const b = new S.TransactionBuilder(await chain.server.getAccount(k.publicKey()), { fee: "10000", networkPassphrase: network.passphrase }).setTimeout(120);
  operations.forEach((o) => b.addOperation(o));
  const tx = b.build();
  tx.sign(k);
  const r = await chain.submit(tx);
  assert.equal(r.status, "success", r.error?.message);
}
const proof = {};

async function order(mode, domain, amount, extra) {
  const token = extra?.token ?? "XLM";
  const prepared = await post("/payments", { mode, from: payer.publicKey(), domain, token, amount, ...extra });
  if (prepared.error) return prepared;
  const tx = assertPayment(prepared.xdr, { passphrase: network.passphrase, contract, mode, from: payer.publicKey(), domain, token: network.tokens[token], amount, to: prepared.to, order: extra?.order });
  tx.sign(payer);
  return { signed: tx.toXDR(), sent: await post("/transactions", { xdr: tx.toXDR() }) };
}
async function until(what, check, seconds = 150) {
  for (let t = 0; t < seconds; t += 3) { const v = await check(); if (v) return v; await sleep(3); }
  throw new Error(`timed out waiting for ${what}`);
}

// 1. A domain that has not joined: paying is refused, holding works.
assert.equal((await get("/domains/shop.test")).status, "no-record");
assert.equal((await order("pay", "shop.test", "3")).error.code, "no-record");
const held = await order("hold", "shop.test", "3", { waitSeconds: 3600 });
assert.equal(held.sent.status, "success");
proof.hold = held.sent.hash;
const again = await post("/transactions", { xdr: held.signed });
assert.equal(again.hash, held.sent.hash, "sending twice must not charge twice");
console.log("held 3 XLM for shop.test", held.sent.hash);

// A second one that nobody will claim. The API asks for longer waits, so this uses the contract's own minimum.
const deadline = Math.floor(Date.now() / 1000) + delay + 310;
const short = S.TransactionBuilder.fromXDR(await chain.prepare(payer.publicKey(), ops.hold(payer.publicKey(), "silent.test", network.tokens.XLM, 20_000_000n, BigInt(deadline))), network.passphrase);
short.sign(payer);
const silent = await chain.submit(short);
assert.equal(silent.status, "success");

// A passkey wallet. It holds no key a server could use, and never pays a network fee.
const phone = passkey();
const wallet = execFileSync("stellar", ["contract", "deploy", "--wasm", "target/wasm32v1-none/release/test_wallet.wasm", "--source", "loaf-deployer", "--network", "testnet", "--", "--key", phone.publicKey.toString("hex")], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
{
  const tx = S.TransactionBuilder.fromXDR(await chain.prepare(payer.publicKey(), new S.Contract(network.tokens.XLM).call("transfer", new S.Address(payer.publicKey()).toScVal(), new S.Address(wallet).toScVal(), S.nativeToScVal(100_000_000n, { type: "i128" }))), network.passphrase);
  tx.sign(payer);
  assert.equal((await chain.submit(tx)).status, "success");
}
assert.equal(await balance("XLM", wallet), 100_000_000n);
const walletDeadline = Math.floor(Date.now() / 1000) + delay + 310;
const rawHold = await chain.approval(wallet, ops.hold(wallet, "silent.test", network.tokens.XLM, 30_000_000n, BigInt(walletDeadline)));
assertApproval(rawHold, { contract, mode: "hold", from: wallet, domain: "silent.test", token: network.tokens.XLM, amount: "3" });
const walletHold = await post("/transactions", { approval: signApproval(rawHold, phone.answer(approvalPayload(rawHold, network.passphrase))) });
assert.equal(walletHold.status, "success", JSON.stringify(walletHold));
proof.passkeyHold = walletHold.hash;
console.log("passkey wallet held 3 XLM", walletHold.hash);

// 2. The shop adds its record. The keeper delivers the money without anyone asking.
let before = await xlm(shop);
dns.set("shop.test", [`v=loaf1 addr=${shop.publicKey()}`]);
const claimed = await until("automatic claim", async () => { const p = await get(`/payments/${payer.publicKey()}/${held.sent.number}`); return p.status === "claimed" && p; });
assert.equal(await xlm(shop) - before, 30_000_000n);
proof.claim = claimed.settledTx;
console.log("shop.test received the waiting 3 XLM", claimed.settledTx);

// 3. Direct payment.
await until("the record", async () => (await get("/domains/shop.test")).status === "ready", 40);
before = await xlm(shop);
const oldSigned = Math.floor(Date.now() / 1000) - 30;
const paid = await order("pay", "shop.test", "1.25");
assert.deepEqual([paid.sent.status, paid.sent.to], ["success", shop.publicKey()]);
assert.equal(await xlm(shop) - before, 12_500_000n);
proof.pay = paid.sent.hash;
console.log("paid shop.test 1.25 XLM directly", paid.sent.hash);

// 3a. An order number the shop can look up.
{
  const o = await order("pay", "shop.test", "1.5", { order: "A-1042" });
  assert.equal(o.sent.status, "success");
  const seen = await until("the order", async () => { const x = await get("/domains/shop.test/orders/A-1042"); return x.received.XLM && x; }, 40);
  assert.deepEqual([seen.received, seen.payments[0].createdTx], [{ XLM: "1.5" }, o.sent.hash]);
  proof.payOrder = o.sent.hash;
  console.log("order A-1042 paid and found by the shop", o.sent.hash);
}

// 3a2. A newer signature lands while a payer is still approving. Their payment must still go through.
{
  const p = await post("/payments", { mode: "pay", from: payer.publicKey(), domain: "shop.test", token: "XLM", amount: "0.5" });
  await sleep(2);
  const { links } = await buildProof("_loaf.shop.test", { fetcher: dns.fetcher });
  assert.equal((await chain.relay(ops.announce("shop.test", links))).status, "success");
  const tx = S.TransactionBuilder.fromXDR(p.xdr, network.passphrase);
  tx.sign(payer);
  const r = await post("/transactions", { xdr: tx.toXDR() });
  assert.equal(r.status, "success", JSON.stringify(r).slice(0, 500));
  proof.payWhileResigned = r.hash;
  console.log("payment survived a newer signature landing first", r.hash);
}

// 3b. The same shop, paid by the passkey wallet.
{
  const asked = { mode: "pay", from: wallet, domain: "shop.test", token: "XLM", amount: "2" };
  const p = await post("/payments", asked);
  assertApproval(p.approval, { ...asked, contract, token: network.tokens.XLM, to: shop.publicKey() });
  const relayerBefore = await xlm(relayer);
  const thief = await post("/transactions", { approval: signApproval(p.approval, passkey().answer(approvalPayload(p.approval, network.passphrase))) });
  assert.ok(thief.error, "another passkey must be refused");
  const reused = await post("/transactions", { approval: signApproval(p.approval, phone.answer(Buffer.alloc(32))) });
  assert.ok(reused.error, "a signature for something else must be refused");
  assert.equal(await xlm(relayer), relayerBefore, "refusals must cost nothing");
  console.log("wrong passkey and reused signature refused:", thief.error.code, reused.error.code);

  before = await xlm(shop);
  const signed = signApproval(p.approval, phone.answer(approvalPayload(p.approval, network.passphrase)));
  const [one, two] = await Promise.all([post("/transactions", { approval: signed }), post("/transactions", { approval: signed })]);
  assert.deepEqual([one.status, two.status, one.hash], ["success", "success", two.hash]);
  assert.equal(await xlm(shop) - before, 20_000_000n);
  assert.equal(await balance("XLM", wallet), 50_000_000n, "the wallet pays the amount and no fee");
  proof.passkeyPay = one.hash;
  console.log("passkey wallet paid shop.test 2 XLM, sent twice, charged once", one.hash);
}

// 3c. USDC: Circle's testnet token, bought on the testnet exchange.
{
  const usdc = new S.Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
  assert.equal(usdc.contractId(network.passphrase), network.tokens.USDC);
  await classic(payer, S.Operation.changeTrust({ asset: usdc }), S.Operation.pathPaymentStrictReceive({ sendAsset: S.Asset.native(), sendMax: "100", destination: payer.publicKey(), destAsset: usdc, destAmount: "5", path: [] }));
  assert.equal((await order("pay", "shop.test", "2.5", { token: "USDC" })).error.code, "no-trustline");
  await classic(shop, S.Operation.changeTrust({ asset: usdc }));
  const usd = await order("pay", "shop.test", "2.5", { token: "USDC" });
  assert.equal(usd.sent.status, "success");
  assert.deepEqual([await balance("USDC", shop.publicKey()), await balance("USDC", payer.publicKey())], [25_000_000n, 25_000_000n]);
  proof.payUsdc = usd.sent.hash;
  console.log("paid shop.test 2.5 USDC", usd.sent.hash);
}

// 4. The shop's address changes: a move, or a theft. Paying stops until the new address has stayed published.
{
  before = await xlm(shop2);
  dns.set("shop.test", [`v=loaf1 addr=${shop2.publicKey()}`]);
  await sleep(21);
  const refused = await order("pay", "shop.test", "1");
  assert.deepEqual([refused.error.code, refused.domain.previousAddress], ["changed", shop.publicKey()]);
  // Skipping the server does not help: the contract refuses too.
  const { links } = await buildProof("_loaf.shop.test", { fetcher: dns.fetcher });
  const direct = await chain.prepare(payer.publicKey(), ops.pay(payer.publicKey(), "shop.test", network.tokens.XLM, 10_000_000n, shop2.publicKey(), links)).catch((e) => explain(e, contract));
  assert.equal(direct.code, "changed");
  assert.equal(await xlm(shop2), before);
  console.log("changed address refused by the server and by the contract");
  await until("the new address to settle", async () => (await get("/domains/shop.test")).status === "ready", 120);
  const moved = await order("pay", "shop.test", "1");
  assert.equal(moved.sent?.to, shop2.publicKey(), JSON.stringify(moved).slice(0, 900));
  proof.payAfterSettling = moved.sent.hash;
  dns.set("shop.test", [`v=loaf1 addr=${shop.publicKey()}`], oldSigned);
  await sleep(21);
  assert.equal((await order("pay", "shop.test", "1")).error.code, "stale-record");
  console.log("paid once settled; replayed old record refused", moved.sent.hash);
}

// 4a. A person at a domain, then another contract paying both names through Loaf.
{
  dns.set("alice@shop.test", [`v=loaf1 addr=${relayer.publicKey()}`]);
  dns.set("shop.test", [`v=loaf1 addr=${shop2.publicKey()}`]);
  await sleep(21);
  const alice = await order("pay", "alice@shop.test", "0.75");
  assert.deepEqual([alice.sent.status, alice.sent.to], ["success", relayer.publicKey()]);
  proof.payPerson = alice.sent.hash;
  console.log("paid alice@shop.test", alice.sent.hash);
  await until("both names to settle", async () => (await chain.read(ops.resolve("alice@shop.test"))) && (await chain.read(ops.resolve("shop.test"))), 150);

  const split = new S.Contract(execFileSync("stellar", ["contract", "deploy", "--wasm", "target/wasm32v1-none/release/split.wasm", "--source", "loaf-deployer", "--network", "testnet", "--", "--loaf", contract], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim());
  const field = (k, val) => new S.xdr.ScMapEntry({ key: S.xdr.ScVal.scvSymbol(k), val });
  const share = (name, amount) => S.xdr.ScVal.scvMap([field("amount", S.nativeToScVal(amount, { type: "i128" })), field("domain", S.xdr.ScVal.scvBytes(Buffer.from(nameWire(name))))]);
  const run = (...shares) => chain.prepare(payer.publicKey(), split.call("split", new S.Address(payer.publicKey()).toScVal(), new S.Address(network.tokens.XLM).toScVal(), S.xdr.ScVal.scvVec(shares)));
  await assert.rejects(run(share("shop.test", 10_000_000n), share("silent.test", 1n)), "one unknown name must stop the whole split");
  const before = await xlm(shop2);
  const tx = S.TransactionBuilder.fromXDR(await run(share("shop.test", 20_000_000n), share("alice@shop.test", 10_000_000n)), network.passphrase);
  tx.sign(payer);
  const r = await chain.submit(tx);
  assert.equal(r.status, "success");
  assert.equal(await xlm(shop2) - before, 20_000_000n);
  proof.split = r.hash;
  proof.splitContract = split.contractId();
  console.log("another contract split 3 XLM between two names", r.hash);
}

// 4c. The practice shop from the website: stolen, refused, recovered, paid.
{
  const customer = await fund();
  const demo = createDemo({ chain: createChain({ rpc: network.rpc, passphrase: network.passphrase, relayer: customer.secret() }), contract, dns, owner: shop.publicKey(), thief: shop2.publicKey(), token: network.tokens.XLM, explorer: network.explorer, store, delay, size: 1 });
  await until("a practice shop", async () => { await demo.tend(); return [...demo.shops.values()][0].state === "ready"; }, 200);
  const s = demo.lease();
  assert.throws(() => demo.lease(), /No practice shop is ready/);
  const stolen = await demo.act(s.id, "steal");
  assert.deepEqual([stolen.address, stolen.settled], [shop2.publicKey(), false]);
  const thiefHad = await xlm(shop2);
  assert.equal((await demo.act(s.id, "pay")).refused, "changed");
  assert.equal(await xlm(shop2), thiefHad, "the thief got nothing");
  assert.equal((await demo.act(s.id, "restore")).settled, true);
  const paid = await demo.act(s.id, "pay");
  assert.deepEqual([paid.paid, paid.to], [true, shop.publicKey()]);
  Object.assign(proof, { stolen: stolen.hash, recoveredAndPaid: paid.hash });
  console.log("practice shop stolen, payment refused, recovered and paid", stolen.hash, paid.hash);
}

// 4b. The sender changes their mind.
{
  const h = await order("hold", "silent.test", "4", { waitSeconds: 3600 });
  const n = h.sent.number;
  await until("the hold", async () => (await get(`/payments/${payer.publicKey()}/${n}`)).status === "waiting", 40);
  const c = await post(`/payments/${payer.publicKey()}/${n}/cancel`, {});
  const tx = assertCancel(c.xdr, { passphrase: network.passphrase, contract, from: payer.publicKey(), number: n });
  tx.sign(payer);
  const r = await post("/transactions", { xdr: tx.toXDR() });
  assert.equal(r.status, "success", JSON.stringify(r));
  proof.takenBack = r.hash;
  console.log("sender took 4 XLM back", r.hash);
}

// 5. Ed25519 domain, with a restart in the middle.
keeper.stop(); await new Promise((r) => { app.close(r); app.closeAllConnections(); }); await sleep(6); store.close();
await boot();
dns.set("ed.test", [`v=loaf1 addr=${shop.publicKey()}`]);
const ed = await order("pay", "ed.test", "0.5");
assert.equal(ed.sent.status, "success");
proof.payEd25519 = ed.sent.hash;
console.log("paid ed.test (Ed25519) after a restart", ed.sent.hash);

// 6. Nobody claimed silent.test: the keeper refunds it by itself.
const refunded = await until("automatic refund", async () => { const p = await get(`/payments/${payer.publicKey()}/${silent.value}`); return p.status === "refunded" && p; }, 420);
assert.ok(refunded.settledAt >= deadline);
proof.refund = refunded.settledTx;
console.log("silent.test refunded automatically", refunded.settledTx);

const back = await until("the passkey wallet's refund", async () => { const p = await get(`/payments/${wallet}/${walletHold.number}`); return p.status === "refunded" && p; }, 200);
assert.equal(await balance("XLM", wallet), 80_000_000n);
proof.passkeyRefund = back.settledTx;
console.log("passkey wallet refunded automatically", back.settledTx);
// Resending the very first payment, long after it settled, must still say it worked.
assert.deepEqual([(await post("/transactions", { xdr: held.signed })).status, (await get(`/accounts/${wallet}/payments`)).payments.length], ["success", 2]);

const list = await until("the index", async () => { const l = (await get(`/accounts/${payer.publicKey()}/payments`)).payments; return l.length === 10 && l; }, 40);
assert.deepEqual(list.map((p) => p.status).sort(), ["claimed", "paid", "paid", "paid", "paid", "paid", "paid", "paid", "refunded", "refunded"]);
assert.equal(await chain.read(new S.Contract(network.tokens.XLM).call("balance", new S.Address(contract).toScVal())), 0n);
const health = await get("/health");
assert.ok(health.ok);
console.log("contract holds", formatAmount(0n), "XLM; health ok; relayer", health.relayerXlm, "XLM");
writeFileSync("deployments/e2e-test-root.json", JSON.stringify({ note: "Test contract that trusts a private test root, not the ICANN root. The domains are fake; the transactions are real.", contract, ranAt: new Date().toISOString(), transactions: proof }, null, 2) + "\n");
process.exit(0);
