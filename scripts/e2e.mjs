// Full run on Stellar testnet through the real HTTP server, with real payments.
// DNS is the private one in test/fake-dns.mjs, so this uses its own TEST contract that trusts that root.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import * as S from "@stellar/stellar-sdk";
import { assertPayment, calls, formatAmount, NETWORKS } from "../lib/loaf.mjs";
import { createApp } from "../server/app.mjs";
import { createChain } from "../server/chain.mjs";
import { createKeeper } from "../server/keeper.mjs";
import { createStore } from "../server/store.mjs";
import { fakeDns } from "../test/fake-dns.mjs";

const network = { name: "testnet", ...NETWORKS.testnet };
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
const contract = execFileSync("stellar", ["contract", "deploy", "--wasm", "target/wasm32v1-none/release/loaf.wasm", "--source", "loaf-deployer", "--network", "testnet", "--", "--roots", JSON.stringify([dns.root])], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
console.log("test contract", contract);

const ops = calls(contract);
const db = join(mkdtempSync(join(tmpdir(), "loaf-")), "e2e.db");
let store, keeper, app, url;
async function boot() {
  store = createStore(db);
  keeper = createKeeper({ chain, store, ops, contract, startLedger, fetcher: dns.fetcher, checkEvery: 10, log: (m) => console.log("  keeper:", m) });
  app = createApp({ chain, store, keeper, ops, network, contract, fetcher: dns.fetcher });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${app.address().port}`;
  keeper.start();
}
await boot();
const get = async (p, o) => (await fetch(url + p, o)).json();
const post = (p, b) => get(p, { method: "POST", body: JSON.stringify(b) });
const xlm = (k) => chain.read(new S.Contract(network.tokens.XLM).call("balance", new S.Address(k.publicKey()).toScVal()));
const proof = {};

async function order(mode, domain, amount, extra) {
  const prepared = await post("/payments", { mode, from: payer.publicKey(), domain, token: "XLM", amount, ...extra });
  if (prepared.error) return prepared;
  const tx = assertPayment(prepared.xdr, { passphrase: network.passphrase, contract, mode, from: payer.publicKey(), domain, token: network.tokens.XLM, amount });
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

// A second one that nobody will claim. The API minimum is 10 minutes, so this uses the contract's 5 minute minimum.
const deadline = Math.floor(Date.now() / 1000) + 320;
const short = S.TransactionBuilder.fromXDR(await chain.prepare(payer.publicKey(), ops.hold(payer.publicKey(), "silent.test", network.tokens.XLM, 20_000_000n, BigInt(deadline))), network.passphrase);
short.sign(payer);
const silent = await chain.submit(short);
assert.equal(silent.status, "success");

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

// 4. The shop moves to a new address, then an attacker replays the old, still signed record.
dns.set("shop.test", [`v=loaf1 addr=${shop2.publicKey()}`]);
await sleep(21);
const moved = await order("pay", "shop.test", "1");
assert.equal(moved.sent.to, shop2.publicKey());
dns.set("shop.test", [`v=loaf1 addr=${shop.publicKey()}`], oldSigned);
await sleep(21);
assert.equal((await order("pay", "shop.test", "1")).error.code, "stale-record");
console.log("new address paid; replayed old record refused");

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

const list = await until("the index", async () => { const l = (await get(`/accounts/${payer.publicKey()}/payments`)).payments; return l.length === 5 && l; }, 40);
assert.deepEqual(list.map((p) => p.status).sort(), ["claimed", "paid", "paid", "paid", "refunded"]);
assert.equal(await chain.read(new S.Contract(network.tokens.XLM).call("balance", new S.Address(contract).toScVal())), 0n);
const health = await get("/health");
assert.ok(health.ok);
console.log("contract holds", formatAmount(0n), "XLM; health ok; relayer", health.relayerXlm, "XLM");
writeFileSync("deployments/e2e-test-root.json", JSON.stringify({ note: "Test contract that trusts a private test root, not the ICANN root. The domains are fake; the transactions are real.", contract, ranAt: new Date().toISOString(), transactions: proof }, null, 2) + "\n");
process.exit(0);
