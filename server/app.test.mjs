import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import * as S from "@stellar/stellar-sdk";
import { approvalPayload, assertApproval, assertCancel, assertPayment, calls, explain, formatAmount, fromWire, NETWORKS, parseAmount, readApproval, signApproval } from "../lib/loaf.mjs";
import { fakeDns } from "../demo/dns.mjs";
import { createApp } from "./app.mjs";
import { createChain } from "./chain.mjs";
import { createNames, skeleton } from "./names.mjs";
import { createRegistry } from "./registry.mjs";
import { createStore } from "./store.mjs";

const network = { name: "testnet", ...NETWORKS.testnet };
const contract = S.StrKey.encodeContract(Buffer.alloc(32, 7));
const other = S.StrKey.encodeContract(Buffer.alloc(32, 8));
const ops = calls(contract);
const payer = S.Keypair.random();
const G = S.Keypair.random().publicKey();
const dns = fakeDns(["ready.test", "two.test", "typo.test", "empty.test", "fresh.test", "moved.test"]);
let app, url, store, chain, submitted;

const wallet = S.StrKey.encodeContract(Buffer.alloc(32, 9));
const sponsored = [];
const records = new Map();
const announced = [];
const now = () => Math.floor(Date.now() / 1000);
let nonce = 0;

/** What Stellar's simulation returns for a smart wallet, built by hand. `change` makes it dishonest. */
function approve(from, op, change = {}) {
  const x = S.xdr, call = op.body().invokeHostFunctionOp().hostFunction().invokeContract();
  const args = call.args(), fn = call.functionName().toString();
  const inv = (c, name, a, subs = []) => new x.SorobanAuthorizedInvocation({
    function: x.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new x.InvokeContractArgs({ contractAddress: new S.Address(c).toScAddress(), functionName: name, args: a })),
    subInvocations: subs,
  });
  const to = new S.Address(fn === "pay" ? G : contract).toScVal();
  const move = inv(change.moveToken ?? S.Address.fromScVal(args[2]).toString(), change.moveFn ?? "transfer", [args[0], change.moveTo ?? to, change.moveAmount ?? args[3]]);
  const root = inv(change.contract ?? contract, fn, fn === "pay" ? args.slice(1, 6) : args, change.subs?.(move) ?? [move]);
  const credentials = change.borrow ? x.SorobanCredentials.sorobanCredentialsSourceAccount()
    : x.SorobanCredentials.sorobanCredentialsAddress(new x.SorobanAddressCredentials({
      address: new S.Address(from).toScAddress(), nonce: x.Int64.fromString(String(++nonce)), signatureExpirationLedger: 200, signature: x.ScVal.scvVoid(),
    }));
  return new x.SorobanAuthorizationEntry({ credentials, rootInvocation: root }).toXDR("base64");
}

const build = (op, source = payer.publicKey()) =>
  new S.TransactionBuilder(new S.Account(source, "1"), { fee: "1000", networkPassphrase: network.passphrase }).addOperation(op).setTimeout(60).build();

before(async () => {
  store = createStore(":memory:");
  chain = {
    relayer: payer.publicKey(),
    latest: async () => 100,
    read: async (op) => {
      const call = op.body().invokeHostFunctionOp().hostFunction().invokeContract();
      if (call.functionName().toString() !== "record") return { signed_at: BigInt(now() - 5), expires: BigInt(now() + 86400) };
      return records.get(fromWire(S.scValToNative(call.args()[0]))) ?? null;
    },
    approval: async (from, op) => approve(from, op),
    sponsor: async ({ op, entry, find, save }) => {
      if (!find()) { sponsored.push({ op, entry }); save("saved"); }
      return { hash: "h", status: "success", value: 1 };
    },
    prepare: async (from, op) => build(op, from).toXDR(),
    submit: async (tx) => (submitted = tx, { hash: tx.hash().toString("hex"), status: "success", value: 1 }),
  };
  const keeper = { status: { ledger: 99, error: null, gap: null }, index: async () => {}, announce: async (d) => announced.push(d), claim: async () => ({ status: "failed", code: "no-trustline", message: "x" }), refund: async () => ({ status: "success", hash: "h" }) };
  app = createApp({ chain, store, keeper, ops, network, contract, fetcher: dns.fetcher, origins: ["https://ok.example"], limits: { lookup: 500, relay: 12 } });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${app.address().port}`;
});
const open = [];
after(() => { app.close(); open.forEach((a) => a.close()); });
beforeEach(() => { submitted = null; });

const get = async (p, o) => { const r = await fetch(url + p, o); return { code: r.status, headers: r.headers, body: await r.json() }; };
const post = (p, b, raw) => get(p, { method: "POST", body: raw ?? JSON.stringify(b) });
const order = (o) => ({ mode: "pay", from: payer.publicKey(), domain: "ready.test", token: "XLM", amount: "1.5", ...o });

test("amounts are exact and floats are refused", () => {
  assert.equal(parseAmount("0.0000001"), 1n);
  assert.equal(parseAmount("123456789.1234567"), 1234567891234567n);
  for (const x of ["0", "-1", "1e3", "1.12345678", "", " 1", "0x1", 1.5, null, "999999999999"]) {
    if (x === "999999999999") assert.equal(parseAmount(x), null); else assert.equal(parseAmount(x), null, String(x));
  }
  assert.equal(formatAmount(15000000n), "1.5");
  assert.equal(formatAmount(100000000n), "10");
  assert.equal(formatAmount(1n), "0.0000001");
});

test("each domain state is reported for what it is", async () => {
  dns.set("ready.test", [`v=loaf1 addr=${G}`]);
  dns.set("two.test", [`v=loaf1 addr=${G}`, `v=loaf1 addr=${G} `]);
  dns.set("typo.test", ["v=loaf1 address=GABC"]);
  dns.set("plain.test", [`v=loaf1 addr=${G}`]);
  const state = async (d) => (await get(`/domains/${d}`)).body;
  const ready = await state("Ready.TEST");
  assert.deepEqual([ready.status, ready.address, ready.recordName], ["ready", G, "_loaf.ready.test"]);
  assert.equal((await state("empty.test")).status, "no-record");
  assert.equal((await state("two.test")).status, "ambiguous-record");
  assert.equal((await state("typo.test")).status, "bad-record");
  const plain = await state("plain.test");
  assert.equal(plain.status, "unsigned");
  assert.equal((await state("shop.co.test")).status, "unsigned", "a signed registry does not sign its customers");
  assert.equal((await state("nobody.test")).status, "not-registered");
  assert.equal(plain.address, undefined, "an unsigned record must never yield an address");
});

test("DNS trouble is an error, not a verdict on the domain", async () => {
  dns.state.down = true;
  const r = await get("/domains/fresh.test");
  dns.state.down = false;
  assert.deepEqual([r.code, r.body.error.code], [502, "dns-down"]);
});

test("a prepared payment is exactly what was asked for", async () => {
  dns.set("ready.test", [`v=loaf1 addr=${G}`]);
  const r = await post("/payments", order());
  assert.deepEqual([r.code, r.body.to], [200, G]);
  const want = { passphrase: network.passphrase, contract, mode: "pay", from: payer.publicKey(), domain: "ready.test", token: network.tokens.XLM, amount: "1.5", to: G };
  assert.ok(assertPayment(r.body.xdr, want));
  for (const lie of [{ amount: "1.6" }, { domain: "evil.test" }, { token: network.tokens.USDC }, { mode: "hold" }, { from: G }, { contract: other }, { to: other }])
    assert.throws(() => assertPayment(r.body.xdr, { ...want, ...lie }), /does not match/);
});

test("pay and hold are offered only when they make sense", async () => {
  dns.set("ready.test", [`v=loaf1 addr=${G}`]);
  assert.equal((await post("/payments", order({ domain: "empty.test" }))).body.error.code, "no-record");
  assert.equal((await post("/payments", order({ domain: "plain.test" }))).body.error.code, "unsigned");
  assert.equal((await post("/payments", order({ mode: "hold", waitSeconds: 1200 }))).body.error.code, "already-ready");
  assert.equal((await post("/payments", order({ mode: "hold", domain: "nobody.test", waitSeconds: 1200 }))).body.error.code, "not-registered");
  const held = await post("/payments", order({ mode: "hold", domain: "empty.test", waitSeconds: 1200 }));
  assert.equal(held.code, 200);
  assert.ok(held.body.deadline > Date.now() / 1000 + 1190);
});

test("bad input is refused before anything is looked up", async () => {
  const cases = [[{ from: "GABC" }, "bad-sender"], [{ domain: "nope" }, "bad-domain"], [{ token: "constructor" }, "bad-token"], [{ amount: 1.5 }, "bad-amount"],
    [{ mode: "steal" }, "bad-mode"], [{ mode: "hold", domain: "empty.test", waitSeconds: 5 }, "bad-deadline"], [{ from: S.Keypair.random().secret() }, "secret-key"]];
  for (const [change, code] of cases) {
    const r = await post("/payments", order(change));
    assert.deepEqual([r.code, r.body.error.code], [400, code]);
  }
  assert.equal((await post("/payments", null, "{")).body.error.code, "bad-json");
  assert.equal((await post("/payments", null, "[]")).body.error.code, "bad-json");
  assert.equal((await post("/payments", null, `"${"x".repeat(70_000)}"`)).code, 413);
});

test("only signed Loaf payments are forwarded", async () => {
  const pay = ops.hold(payer.publicKey(), "a.test", network.tokens.XLM, 1n, 9n);
  const foreign = build(calls(other).hold(payer.publicKey(), "a.test", network.tokens.XLM, 1n, 9n));
  const classic = build(S.Operation.payment({ destination: G, asset: S.Asset.native(), amount: "1" }));
  const refund = build(ops.refund(payer.publicKey(), 1));
  for (const tx of [foreign, classic, refund]) { tx.sign(payer); assert.equal((await post("/transactions", { xdr: tx.toXDR() })).body.error.code, "bad-transaction"); }
  const tx = build(pay);
  assert.equal((await post("/transactions", { xdr: tx.toXDR() })).body.error.code, "unsigned-transaction");
  assert.equal(submitted, null);
  tx.sign(payer);
  const r = await post("/transactions", { xdr: tx.toXDR() });
  assert.deepEqual([r.body.status, r.body.number], ["success", 1]);
});

test("claims and refunds respect the deadline", async () => {
  const now = Math.floor(Date.now() / 1000);
  const row = { from: payer.publicKey(), domain: "empty.test", token: network.tokens.XLM, amount: "10000000", at: now, tx: "t" };
  store.held({ ...row, number: 1, deadline: now + 900 });
  store.held({ ...row, number: 2, deadline: now - 1 });
  const at = (n, how) => post(`/payments/${payer.publicKey()}/${n}/${how}`, {});
  assert.equal((await at(1, "refund")).body.error.code, "too-early");
  assert.equal((await at(2, "claim")).body.error.code, "deadline-passed");
  assert.equal((await at(1, "claim")).body.error.code, "no-trustline");
  assert.equal((await at(2, "refund")).code, 200);
  assert.equal((await at(3, "refund")).code, 404);
  assert.equal((await get("/domains/empty.test/payments")).body.payments.length, 2);
});

test("only listed websites get browser access, and relays are rate limited", async () => {
  assert.equal((await get("/config", { headers: { origin: "https://ok.example" } })).headers.get("access-control-allow-origin"), "https://ok.example");
  assert.equal((await get("/config", { headers: { origin: "https://evil.example" } })).headers.get("access-control-allow-origin"), null);
  let last;
  for (let i = 0; i < 13; i++) last = await post("/transactions", {});
  assert.equal(last.code, 429);
  assert.equal((await get("/domains/%zz")).code, 400);
  assert.equal((await get("/payments")).code, 405);
});

test("replayed events do not duplicate or reopen a payment", () => {
  const s = createStore(":memory:");
  const e = { from: "G1", number: 1, domain: "a.test", token: "t", amount: "5", deadline: 9, at: 1, tx: "a" };
  s.held(e); s.held(e);
  s.settle({ ...e, to: "G2", tx: "b" }, "claimed");
  s.held(e);
  s.settle({ ...e, tx: "c" }, "refunded");
  assert.deepEqual(s.byDomain("a.test").map((p) => [p.status, p.settled_tx]), [["claimed", "b"]]);
});

test("a token's error number is never read as ours", () => {
  const token = network.tokens.USDC;
  const at = (origin, number) => explain(Object.assign(new Error(`Error(Contract, #${number})`), { origin, number }), contract).code;
  assert.deepEqual([at(contract, 13), at(token, 13), at(contract, 10), at(token, 10), at(other, 13)], ["bad-record", "no-trustline", "bad-proof", "low-balance", "failed"]);
  assert.equal(explain(new Error("Error(Contract, #13)"), contract).code, "failed", "unknown origin must not be guessed");
});

test("a smart wallet approves exactly what was asked for", async () => {
  dns.set("ready.test", [`v=loaf1 addr=${G}`]);
  const r = await post("/payments", order({ from: wallet }));
  assert.deepEqual([r.code, r.body.xdr, r.body.to], [200, undefined, G]);
  const want = { contract, mode: "pay", from: wallet, domain: "ready.test", token: network.tokens.XLM, amount: "1.5", to: G };
  assert.ok(assertApproval(r.body.approval, want));
  for (const lie of [{ amount: "1.6" }, { domain: "evil.test" }, { token: network.tokens.USDC }, { mode: "hold" }, { from: other }, { contract: other }, { to: payer.publicKey() }])
    assert.throws(() => assertApproval(r.body.approval, { ...want, ...lie }), /does not match/);
  assert.equal(approvalPayload(r.body.approval, network.passphrase).length, 32);
});

test("the relayer pays for Loaf payments and nothing else", async () => {
  dns.set("ready.test", [`v=loaf1 addr=${G}`]);
  const sign = (a) => signApproval(a, S.nativeToScVal("signed"));
  const { app: a, url: u } = await second({});
  const send = (approval) => fetch(`${u}/transactions`, { method: "POST", body: JSON.stringify({ approval }) }).then((r) => r.json());
  const hold = ops.hold(wallet, "empty.test", network.tokens.XLM, 5n, 99n);
  const lies = [{ contract: other }, { moveToken: other }, { moveFn: "approve" }, { moveAmount: S.nativeToScVal(6n, { type: "i128" }) },
    { moveTo: new S.Address(other).toScVal() }, { subs: (m) => [m, m] }, { subs: () => [] }];
  for (const lie of lies) assert.equal((await send(sign(approve(wallet, hold, lie)))).error?.code, "bad-transaction", JSON.stringify(Object.keys(lie)));
  assert.equal(readApproval(approve(wallet, hold, { borrow: true }), contract), null, "must not borrow the fee payer's approval");
  assert.equal(readApproval(approve(payer.publicKey(), hold), contract), null);
  assert.equal(readApproval("AAAA", contract), null);
  assert.equal(sponsored.length, 0);
  a.close();
});

test("one approval leads to one transaction, however often it is sent", async () => {
  const { app: a, url: u } = await second({});
  const send = (approval) => fetch(`${u}/transactions`, { method: "POST", body: JSON.stringify({ approval }) }).then((r) => r.json());
  const raw = approve(wallet, ops.pay(wallet, "ready.test", network.tokens.XLM, 5n, G, []));
  assert.equal((await send(raw)).error.code, "unsigned-transaction");
  const signed = signApproval(raw, S.nativeToScVal("signed"));
  sponsored.length = 0;
  for (let i = 0; i < 3; i++) assert.equal((await send(signed)).status, "success");
  assert.equal(sponsored.length, 1);
  a.close();
});

test("fees covered per hour are capped, but a retry still gets its answer", async () => {
  const { app: a, url: u } = await second({ perHour: 1 });
  const send = (approval) => fetch(`${u}/transactions`, { method: "POST", body: JSON.stringify({ approval }) }).then((r) => r.status);
  const one = () => signApproval(approve(wallet, ops.hold(wallet, "empty.test", network.tokens.XLM, 5n, 99n)), S.nativeToScVal("signed"));
  const first = one();
  assert.deepEqual([await send(first), await send(one()), await send(first)], [200, 429, 200]);
  a.close();
});

async function second(limits, more = {}) {
  const app = createApp({ chain, store: createStore(":memory:"), keeper: { status: {}, announce: async () => {} }, ops, network, contract, fetcher: dns.fetcher, limits, ...more });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  open.push(app);
  return { app, url: `http://127.0.0.1:${app.address().port}` };
}

test("resending a payment that already went through reports success", async () => {
  const c = createChain({ rpc: network.rpc, passphrase: network.passphrase, relayer: payer.secret() });
  const late = { status: "ERROR", errorResult: { result: () => ({ switch: () => ({ name: "txBadSeq" }) }) } };
  c.server.sendTransaction = async () => late;
  const tx = build(ops.refund(payer.publicKey(), 1));
  c.server.getTransaction = async () => ({ status: "SUCCESS" });
  assert.equal((await c.submit(tx)).status, "success");
  let asked = 0;
  c.server.getTransaction = async () => ({ status: asked++ ? "SUCCESS" : "NOT_FOUND" });
  assert.equal((await c.submit(tx)).status, "success", "settled between the two looks");
  c.server.getTransaction = async () => ({ status: "NOT_FOUND" });
  assert.match((await c.submit(tx)).error.message, /txBadSeq/);
  c.server.getTransaction = async () => { throw new Error("down"); };
  await assert.rejects(c.submit(tx), /down/, "without an answer it must not say the payment failed");
});

test("only the website's proxy can say who its visitor is", async () => {
  const app = createApp({ chain, store: createStore(":memory:"), keeper: { status: {} }, ops, network, contract, fetcher: dns.fetcher, limits: { relay: 1 }, proxyKey: "k".repeat(32) });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const hit = (key, client) => fetch(`http://127.0.0.1:${app.address().port}/transactions`, { method: "POST", body: "{}", headers: { "x-loaf-key": key, "x-loaf-client": client } }).then((r) => r.status);
  const key = "k".repeat(32);
  assert.deepEqual([await hit(key, "a"), await hit(key, "b"), await hit(key, "a")], [400, 400, 429]);
  assert.deepEqual([await hit("wrong", "c"), await hit("wrong", "d")], [400, 429]);
  app.close();
});

test("a changed address is paused, explained and put on record", async () => {
  const before = S.Keypair.random().publicKey();
  const rec = (o) => ({ address: before, trusted: null, signed_at: BigInt(now() - 900), first_signed: BigInt(now() - 900), ready_at: BigInt(now() - 300), settled: true, changed: false, ...o });
  dns.set("moved.test", [`v=loaf1 addr=${G}`]);
  const look = async (r) => { records.set("moved.test", rec(r)); return (await get("/domains/moved.test")).body; };

  const fresh = await look({});
  assert.deepEqual([fresh.status, fresh.previousAddress, announced.splice(0)], ["changed", before, ["moved.test"]]);
  assert.ok(fresh.readyAt >= now() + 595);
  const paid = await post("/payments", order({ domain: "moved.test" }));
  assert.deepEqual([paid.code, paid.body.error.code, paid.body.xdr], [409, "changed", undefined]);
  assert.equal((await post("/payments", order({ domain: "moved.test", mode: "hold", waitSeconds: 3600 }))).code, 200, "money can wait instead");
  announced.length = 0;

  const settling = { address: G, trusted: before, settled: false, changed: true };
  assert.equal((await look({ ...settling, ready_at: BigInt(now() + 60) })).status, "changed");
  assert.equal((await look({ ...settling, first_signed: BigInt(now() - 100) })).status, "changed", "time passed, but no new signature");
  assert.equal((await look(settling)).status, "ready", "settled in fact, the next payment records it");
  assert.equal((await look({ address: other, trusted: G, settled: false, changed: true })).status, "ready", "the owner put the old address back");
  assert.equal((await look({ signed_at: BigInt(now() + 50) })).status, "stale-record");
  assert.deepEqual(announced, [], "nothing to announce in any of these");
});

test("risky names need the payer to confirm", async () => {
  const dates = { registered: now() - 3 * 86400, expires: now() + 5 * 86400 };
  const { url: u } = await second({}, { similar: (d) => (d === "ready.test" ? "real.test" : null), registry: async () => dates });
  const ask = (b) => fetch(`${u}/payments`, { method: "POST", body: JSON.stringify(order(b)) }).then((r) => r.json());
  dns.set("ready.test", [`v=loaf1 addr=${G}`]);
  const no = await ask({});
  assert.deepEqual([no.error.code, no.warnings.map((w) => w.code), no.xdr], ["confirm", ["lookalike", "new-domain"], undefined]);
  assert.ok((await ask({ confirm: true })).xdr);
  const wait = (days) => ask({ domain: "empty.test", mode: "hold", waitSeconds: days * 86400 });
  assert.deepEqual((await wait(7)).warnings.map((w) => w.code), ["new-domain", "expires"]);
  assert.deepEqual((await wait(1)).warnings.map((w) => w.code), ["new-domain"]);
});

test("lookalikes are caught and ordinary names are left alone", () => {
  const similar = createNames(["google.com", "circle.com", "kraken.com", "moneygram.com", "bbc.co.uk"]);
  for (const [fake, real] of [["circ1e.com", "circle.com"], ["cirlce.com", "circle.com"], ["circe.com", "circle.com"], ["rnoneygram.com", "moneygram.com"],
    ["kra\u043aen.com", null], [new URL("http://kr\u0430ken.com").hostname, "kraken.com"], ["circle.com.pay-now.io", "circle.com"], ["circle.co", "circle.com"]])
    if (real) assert.equal(similar(fake), real, fake);
  for (const fine of ["circle.com", "pay.circle.com", "bakery.com", "bbc.com", "shop.co.uk", "abc.co.uk"]) assert.equal(similar(fine), null, fine);
  assert.equal(skeleton("paypa1.com"), skeleton("paypal.com"));
});

test("registry dates are optional and never block a payment", async () => {
  const reply = (body, ok = true) => ({ ok, json: async () => body });
  const list = { services: [[["test"], ["https://rdap.example/"]]] };
  const asked = [];
  const lookup = createRegistry({ fetcher: async (url) => {
    asked.push(url);
    if (url.includes("iana")) return reply(list);
    return url.endsWith("/shop.co.test") ? reply({ events: [{ eventAction: "registration", eventDate: "2026-01-01T00:00:00Z" }] }) : reply({}, false);
  } });
  assert.deepEqual(await lookup("shop.co.test"), { registered: 1767225600, expires: null });
  assert.equal(await lookup("shop.unknown"), null);
  await lookup("shop.co.test");
  assert.equal(asked.length, 3, "answers are remembered");
  assert.equal(await createRegistry({ fetcher: async () => { throw new Error("down"); } })("a.test"), null);
});

test("only the sender's own waiting payment can be taken back", async () => {
  store.held({ from: payer.publicKey(), number: 41, domain: "empty.test", token: network.tokens.XLM, amount: "5", deadline: now() + 900, at: now(), tx: "t" });
  const r = await post(`/payments/${payer.publicKey()}/41/cancel`, {});
  const want = { passphrase: network.passphrase, contract, from: payer.publicKey(), number: 41 };
  assert.ok(assertCancel(r.body.xdr, want));
  assert.throws(() => assertCancel(r.body.xdr, { ...want, number: 42 }), /does not match/);
  assert.throws(() => assertCancel(build(ops.refund(payer.publicKey(), 41)).toXDR(), want), /does not match/);
  assert.equal((await post(`/payments/${payer.publicKey()}/999/cancel`, {})).code, 404);
});

test("order numbers travel with the payment and cannot be swapped", async () => {
  const { url: u } = await second({});
  const ask = (b) => fetch(`${u}/payments`, { method: "POST", body: JSON.stringify(order(b)) }).then((r) => r.json());
  dns.set("ready.test", [`v=loaf1 addr=${G}`]);
  const p = await ask({ order: " A-1042 " });
  assert.equal(p.order, "A-1042");
  const want = { passphrase: network.passphrase, contract, mode: "pay", from: payer.publicKey(), domain: "ready.test", token: network.tokens.XLM, amount: "1.5", to: G, order: "A-1042" };
  assert.ok(assertPayment(p.xdr, want));
  for (const wrong of ["A-1043", ""]) assert.throws(() => assertPayment(p.xdr, { ...want, order: wrong }), /does not match/);
  for (const bad of ["x".repeat(65), "<b>", 7, "a/b"]) assert.equal((await ask({ order: bad })).error.code, "bad-order", String(bad));
  const h = await ask({ order: "B 7", mode: "hold", domain: "empty.test", waitSeconds: 1200 });
  assert.ok(assertPayment(h.xdr, { ...want, mode: "hold", domain: "empty.test", order: "B 7" }));
  const w = await ask({ order: "C-1", from: wallet });
  assert.throws(() => assertApproval(w.approval, { ...want, from: wallet, order: "C-2" }), /does not match/);
  assert.ok(assertApproval(w.approval, { ...want, from: wallet, order: "C-1" }));
});

test("a shop sees what arrived for an order, and what is only waiting", async () => {
  const s = createStore(":memory:");
  const { url: u } = await second({}, { store: s });
  const row = { from: payer.publicKey(), domain: "shop.test", token: network.tokens.XLM, at: now(), tx: "t", to: G, order: "42" };
  s.paid({ ...row, id: "1", amount: "15000000" });
  s.paid({ ...row, id: "2", amount: "5000000" });
  s.paid({ ...row, id: "3", amount: "9000000", order: "43" });
  s.held({ ...row, number: 1, amount: "30000000", deadline: now() + 900 });
  const get = (p) => fetch(u + p).then((r) => r.json());
  const o = await get("/domains/shop.test/orders/42");
  assert.deepEqual([o.received, o.waiting, o.payments.length], [{ XLM: "2" }, { XLM: "3" }, 3]);
  assert.deepEqual((await get("/domains/other.test/orders/42")).received, {});
  assert.deepEqual((await get("/unclaimed")).domains.map((d) => [d.domain, d.waiting]), [["shop.test", { XLM: "3" }]]);
});

test("people have their own names, separate from the website", async () => {
  dns.set("alice@ready.test", [`v=loaf1 addr=${other}`]);
  dns.set("ready.test", [`v=loaf1 addr=${G}`]);
  const { url: u } = await second({}, { similar: (d) => (d === "ready.test" ? "real.test" : null) });
  const get = (p) => fetch(u + p).then((r) => r.json());
  const a = await get("/domains/Alice@Ready.test");
  assert.deepEqual([a.domain, a.status, a.address, a.recordName, a.warnings[0].similarTo], ["alice@ready.test", "ready", other, "alice._loaf.ready.test", "alice@real.test"]);
  assert.equal((await get("/domains/alice._loaf.ready.test")).domain, "alice@ready.test", "one person, one spelling");
  const bob = await get("/domains/bob@ready.test");
  assert.deepEqual([bob.status, bob.message], ["no-record", "bob@ready.test has not added a payment record yet."]);
  for (const bad of ["a.b@ready.test", "-a@ready.test", "a@b@ready.test"]) assert.equal((await get(`/domains/${bad}`)).error?.code, "bad-domain", bad);
  const op = ops.record("alice@ready.test").body().invokeHostFunctionOp().hostFunction().invokeContract().args()[0];
  assert.equal(fromWire(S.scValToNative(op)), "alice@ready.test");
});

test("other apps can check an address against a website", async () => {
  dns.set("ready.test", [`v=loaf1 addr=${G}`]);
  const { url: u } = await second({});
  const check = (a) => fetch(`${u}/domains/ready.test/verify/${a}`).then((r) => r.json());
  assert.deepEqual([(await check(G)).match, (await check(G)).safe], [true, false], "right address, but not settled yet");
  records.set("ready.test", { address: G, trusted: null, signed_at: 1n, first_signed: 1n, ready_at: 2n, settled: true, changed: false });
  assert.equal((await check(G)).safe, true);
  assert.deepEqual([(await check(other)).match, (await check(other)).safe], [false, false]);
  records.delete("ready.test");
  assert.equal((await check("nope")).error.code, "bad-address");
});
