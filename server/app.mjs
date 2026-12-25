import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import * as S from "@stellar/stellar-sdk";
import { buildProof, cleanDomain, DnsError, nameservers, paymentName, readRecord } from "../lib/dns.mjs";
import { explain, formatAmount, parseAmount, readApproval, readCall } from "../lib/loaf.mjs";

class ApiError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    Object.assign(this, { status, code, extra });
  }
}
const bad = (code, message) => new ApiError(400, code, message);

const GUIDES = [
  [/cloudflare/, "Cloudflare", "Open DNS, then Settings, and choose Enable DNSSEC.", "https://developers.cloudflare.com/dns/dnssec/"],
  [/registrar-servers/, "Namecheap", "Open Advanced DNS and turn on the DNSSEC switch.", null],
  [/domaincontrol/, "GoDaddy", "Open the domain, choose DNS, then DNSSEC, and select Turn On DNSSEC.", "https://www.godaddy.com/en-in/help/turn-dnssec-on-or-off-6420"],
  [/awsdns/, "Amazon Route 53", "Turn on DNSSEC signing for the hosted zone, then add the DS record at your registrar.", "https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/dns-configuring-dnssec.html"],
];

export function createApp({ chain, store, keeper, ops, network, contract, fetcher, origins = [], limits = {}, proxyKey = "" }) {
  const symbols = Object.fromEntries(Object.entries(network.tokens).map(([k, v]) => [v, k]));
  const proofs = new Map();

  /** Fresh for 20 seconds, and one lookup at a time per domain. */
  function proof(domain) {
    const hit = proofs.get(domain);
    if (hit && hit.until > Date.now()) return hit.value;
    const value = buildProof(paymentName(domain), { fetcher });
    proofs.set(domain, { value, until: Date.now() + 20_000 });
    value.catch(() => proofs.delete(domain));
    if (proofs.size > 500) proofs.delete(proofs.keys().next().value);
    return value;
  }

  async function guide(domain) {
    const ns = await nameservers(domain, { fetcher }).catch(() => []);
    const g = GUIDES.find(([re]) => ns.some((n) => re.test(n)));
    return g ? { provider: g[1], step: g[2], url: g[3] } : { provider: null, step: "Ask your DNS provider to turn on DNSSEC.", url: null };
  }

  /** ready | no-record | unsigned | not-registered | a record problem. DNS trouble is an error, never "unsigned". */
  async function inspect(domain) {
    const base = { domain, recordName: paymentName(domain) };
    try {
      const p = await proof(domain);
      const address = readRecord(p.records);
      const checked = await chain.read(ops.prove(p.links)).catch((e) => {
        const why = explain(e, contract);
        if (why.code === "failed") throw new ApiError(502, "stellar-down", "Stellar did not answer. Try again.");
        throw new DnsError(why.code, why.message);
      });
      return { ...base, status: "ready", address, signedBy: p.zone, signedAt: Number(checked.signed_at), expiresAt: Number(checked.expires) };
    } catch (e) {
      if (!(e instanceof DnsError)) throw e;
      if (e.code === "unreachable" || e.code === "bad-answer") throw new ApiError(502, "dns-down", "The domain's DNS could not be read. Try again.");
      return { ...base, status: e.code, message: e.message, ...(e.code === "unsigned" && { enableDnssec: await guide(domain) }) };
    }
  }

  const view = (p) => ({
    kind: p.kind, domain: p.domain, from: p.sender, number: p.number, token: symbols[p.token] ?? p.token,
    amount: formatAmount(p.amount), status: p.status, to: p.recipient, deadline: p.deadline, createdAt: p.created_at,
    createdTx: p.created_tx, settledAt: p.settled_at, settledTx: p.settled_tx, problem: p.problem,
  });

  function domainOf(text) {
    try { return cleanDomain(text); } catch (e) { throw bad("bad-domain", e.message); }
  }
  function sender(text) {
    if (typeof text !== "string" || !(S.StrKey.isValidEd25519PublicKey(text) || S.StrKey.isValidContract(text))) throw bad("bad-sender", "The sending account must be a Stellar address that starts with G or C.");
    return text;
  }
  function held(from, number) {
    sender(from);
    const p = /^\d{1,9}$/.test(number) && store.payment(from, Number(number));
    if (!p) throw new ApiError(404, "not-found", "No such waiting payment.");
    return p;
  }

  async function prepare(b) {
    const from = sender(b.from);
    const domain = domainOf(b.domain);
    const token = Object.hasOwn(network.tokens, b.token) && network.tokens[b.token];
    if (!token) throw bad("bad-token", `Choose one of: ${Object.keys(network.tokens).join(", ")}.`);
    const amount = parseAmount(b.amount);
    if (!amount) throw bad("bad-amount", "Enter an amount above zero with up to 7 decimals.");
    if (b.mode !== "pay" && b.mode !== "hold") throw bad("bad-mode", 'mode must be "pay" or "hold".');

    const state = await inspect(domain);
    let op, deadline;
    if (b.mode === "pay") {
      if (state.status !== "ready") throw new ApiError(409, state.status, state.message, { domain: state });
      op = ops.pay(from, domain, token, amount, (await proof(domain)).links);
    } else {
      if (state.status === "ready") throw new ApiError(409, "already-ready", "This domain can be paid right now.", { domain: state });
      // Anyone could register a free name later and take the money.
      if (state.status === "not-registered") throw new ApiError(409, state.status, state.message, { domain: state });
      const wait = b.waitSeconds;
      if (!Number.isInteger(wait) || wait < 600 || wait > 89 * 86_400) throw bad("bad-deadline", "waitSeconds must be between 600 (10 minutes) and 7689600 (89 days).");
      deadline = Math.floor(Date.now() / 1000) + wait;
      op = ops.hold(from, domain, token, amount, BigInt(deadline));
    }
    try {
      const signThis = from[0] === "C" ? { approval: await chain.approval(from, op) } : { xdr: await chain.prepare(from, op) };
      return { mode: b.mode, ...signThis, from, domain, token: b.token, amount: formatAmount(amount), to: state.address ?? null, deadline: deadline ?? null };
    } catch (e) {
      throw chainError(e);
    }
  }

  function chainError(e) {
    if (/timed out|fetch failed|ECONN|status code 5/i.test(e.message)) return new ApiError(502, "stellar-down", "Stellar did not answer. Try again.");
    const why = explain(e, contract);
    return new ApiError(409, why.code, why.message);
  }

  async function submit(b) {
    if (b.approval !== undefined) return submitApproval(b.approval);
    const call = typeof b.xdr === "string" && readCall(b.xdr, network.passphrase, contract);
    if (!call || !["pay", "hold"].includes(call.fn)) throw bad("bad-transaction", "Only Loaf payments can be sent here.");
    if (!call.tx.signatures.length) throw bad("unsigned-transaction", "The payment has not been signed.");
    return report(await chain.submit(call.tx), call.fn);
  }

  /** The approval itself says what to pay, so nothing else in the request is believed. */
  async function submitApproval(encoded) {
    const a = typeof encoded === "string" && readApproval(encoded, contract);
    if (!a || domainOf(a.domain) !== a.domain) throw bad("bad-transaction", "Only Loaf payments can be sent here.");
    if (!a.signed) throw bad("unsigned-transaction", "The payment has not been signed.");
    const now = Math.floor(Date.now() / 1000);
    let op = null;
    if (!store.sponsored(a.id)) {
      if (store.sponsoredSince(now - 3600) >= perHour) throw new ApiError(429, "slow-down", "Loaf has covered too many fees this hour. Try again later.");
      if (a.mode === "hold") op = ops.hold(a.from, a.domain, a.token, a.amount, a.deadline);
      else {
        const p = await proof(a.domain).catch((e) => { throw new ApiError(e.code === "unreachable" ? 502 : 409, e.code ?? "failed", e.message); });
        op = ops.pay(a.from, a.domain, a.token, a.amount, p.links);
      }
    }
    try {
      const r = await chain.sponsor({ op, entry: a.entry, find: () => store.sponsored(a.id), save: (x) => store.saveSponsored(a.id, x, now) });
      return report(r, a.mode);
    } catch (e) {
      throw e instanceof ApiError ? e : chainError(e);
    }
  }

  function report(r, mode) {
    const out = { hash: r.hash, status: r.status, explorer: `${network.explorer}/tx/${r.hash}` };
    if (r.status === "success") return { ...out, ...(mode === "hold" ? { number: r.value } : { to: r.value }) };
    if (r.status === "unknown") return { ...out, message: "Stellar has not confirmed this yet. Send the same signed payment again to check; it cannot be charged twice." };
    const why = /txBadAuth/i.test(r.error.message) ? { code: "bad-signature", message: "The signature does not belong to the sending account." }
      : /txBadSeq|txTooLate/i.test(r.error.message) ? { code: "out-of-date", message: "This payment went out of date. Prepare it again." } : explain(r.error, contract);
    throw new ApiError(409, why.code, why.message, out);
  }

  async function settle(p, how) {
    if (p.status !== "waiting") return { payment: view(p) };
    const late = Date.now() / 1000 >= p.deadline;
    if (how === "claim" && late) throw new ApiError(409, "deadline-passed", "The deadline has passed, so this money can only go back to the sender.");
    if (how === "refund" && !late) throw new ApiError(409, "too-early", "This money can still be claimed. It can be refunded after the deadline.");
    let r;
    try { r = await keeper[how](p); } catch (e) {
      if (e instanceof DnsError) throw new ApiError(e.code === "unreachable" ? 502 : 409, e.code, e.message);
      throw e;
    }
    if (r.status === "failed") throw new ApiError(409, r.code, r.message);
    await keeper.index().catch(() => {});
    return { hash: r.hash ?? null, status: r.status, payment: view(store.payment(p.sender, p.number)) };
  }

  const routes = [
    ["GET", /^\/health$/, async () => {
      const [ledger, balance] = await Promise.all([chain.latest(), chain.read(new S.Contract(network.tokens.XLM).call("balance", new S.Address(chain.relayer).toScVal()))]);
      const lag = ledger - keeper.status.ledger;
      return { ok: lag < 60 && !keeper.status.error, network: network.name, contract, ledger, indexedLedger: keeper.status.ledger, keeperError: keeper.status.error, historyGap: keeper.status.gap, relayer: chain.relayer, relayerXlm: formatAmount(balance) };
    }],
    ["GET", /^\/config$/, () => ({ network: network.name, passphrase: network.passphrase, rpc: network.rpc, explorer: network.explorer, contract, tokens: network.tokens })],
    ["GET", /^\/domains\/([^/]+)$/, (m) => inspect(domainOf(m[1])), "lookup"],
    ["GET", /^\/domains\/([^/]+)\/payments$/, (m) => ({ payments: store.byDomain(domainOf(m[1])).map(view) })],
    ["GET", /^\/accounts\/([^/]+)\/payments$/, (m) => ({ payments: store.bySender(sender(m[1])).map(view) })],
    ["GET", /^\/activity$/, () => ({ payments: store.recent(20).map(view) })],
    ["POST", /^\/payments$/, (_, b) => prepare(b), "lookup"],
    ["POST", /^\/transactions$/, (_, b) => submit(b), "relay"],
    ["GET", /^\/payments\/([^/]+)\/([^/]+)$/, (m) => view(held(m[1], m[2]))],
    ["POST", /^\/payments\/([^/]+)\/([^/]+)\/(claim|refund)$/, (m) => settle(held(m[1], m[2]), m[3]), "relay"],
  ];

  const { perHour = 120, ...buckets } = limits;
  const perMinute = { lookup: 60, relay: 20, ...buckets };
  const seen = new Map();
  function limit(ip, bucket) {
    const slot = Math.floor(Date.now() / 60_000);
    const key = `${ip}|${bucket}`;
    const n = seen.get(key)?.slot === slot ? seen.get(key).n + 1 : 1;
    if (seen.size > 20_000) seen.clear();
    seen.set(key, { slot, n });
    if (n > perMinute[bucket]) throw new ApiError(429, "slow-down", "Too many requests. Wait a minute and try again.");
  }

  /** The website's proxy names its visitor and proves itself with a key; the local reverse proxy uses X-Real-IP. */
  function caller(req) {
    const given = Buffer.from(String(req.headers["x-loaf-key"] ?? ""));
    const key = Buffer.from(proxyKey);
    if (key.length && given.length === key.length && timingSafeEqual(given, key)) return String(req.headers["x-loaf-client"] ?? "site");
    const peer = req.socket.remoteAddress;
    return (peer === "127.0.0.1" && req.headers["x-real-ip"]) || peer;
  }

  async function body(req) {
    let size = 0;
    const parts = [];
    for await (const c of req) {
      if ((size += c.length) > 64_000) throw new ApiError(413, "too-large", "The request is too large.");
      parts.push(c);
    }
    let b;
    try { b = JSON.parse(Buffer.concat(parts).toString() || "{}"); } catch { throw bad("bad-json", "The request is not valid JSON."); }
    if (!b || typeof b !== "object" || Array.isArray(b)) throw bad("bad-json", "The request must be a JSON object.");
    if (/S[A-Z2-7]{55}/.test(Object.values(b).filter((v) => typeof v === "string" && v.length < 200).join(" "))) throw bad("secret-key", "Never send a secret key. Nothing was saved.");
    return b;
  }

  return createServer(async (req, res) => {
    const send = (code, data) => {
      res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.end(JSON.stringify(data, (_, v) => (typeof v === "bigint" ? String(v) : v)));
    };
    try {
      const origin = req.headers.origin;
      if (origin && origins.includes(origin)) {
        res.setHeader("access-control-allow-origin", origin);
        res.setHeader("access-control-allow-headers", "content-type");
        res.setHeader("access-control-allow-methods", "GET, POST");
        res.setHeader("vary", "origin");
      }
      if (req.method === "OPTIONS") return res.writeHead(204).end();
      let path;
      try { path = decodeURIComponent(new URL(req.url, "http://x").pathname); } catch { throw bad("bad-path", "Unreadable address."); }
      const found = routes.filter(([, re]) => re.test(path));
      if (!found.length) throw new ApiError(404, "no-route", "Nothing here.");
      const route = found.find(([m]) => m === req.method);
      if (!route) throw new ApiError(405, "wrong-method", "Wrong method.");
      if (route[3]) limit(caller(req), route[3]);
      send(200, await route[2](route[1].exec(path), req.method === "POST" ? await body(req) : null));
    } catch (e) {
      if (e instanceof ApiError) return send(e.status, { error: { code: e.code, message: e.message }, ...e.extra });
      console.error(req.method, req.url, e);
      send(/timed out|fetch failed/i.test(e.message) ? 502 : 500, { error: { code: "server", message: "Something went wrong on our side. Try again." } });
    }
  });
}
