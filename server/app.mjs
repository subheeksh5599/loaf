import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import * as S from "@stellar/stellar-sdk";
import { buildProof, cleanName, DnsError, hostOf, nameservers, paymentName, readRecord } from "../lib/dns.mjs";
import { cleanOrder, explain, formatAmount, parseAmount, readApproval, readCall } from "../lib/loaf.mjs";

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

export function createApp({ chain, store, keeper, ops, network, contract, fetcher, origins = [], limits = {}, proxyKey = "", delay = 600, similar = () => null, registry = async () => null, demo = null }) {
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
    const ns = await nameservers(hostOf(domain), { fetcher }).catch(() => []);
    const g = GUIDES.find(([re]) => ns.some((n) => re.test(n)));
    return g ? { provider: g[1], step: g[2], url: g[3] } : { provider: null, step: "Ask your DNS provider to turn on DNSSEC.", url: null };
  }

  const MONTH = 30 * 86_400;
  const date = (t) => new Date(t * 1000).toISOString().slice(0, 10);

  /** Reasons to look twice. The payer has to confirm them. */
  function warningsFor(domain, dates, deadline) {
    const now = Date.now() / 1000;
    const host = hostOf(domain);
    const alike = similar(host);
    return [
      alike && { code: "lookalike", message: `This is not ${alike}. Check the spelling.`, similarTo: domain.replace(host, alike) },
      !alike && host.includes("xn--") && { code: "special-letters", message: "This name uses letters that can look like ordinary ones. Check it with the owner." },
      dates?.registered > now - MONTH && { code: "new-domain", message: `This website was registered on ${date(dates.registered)}. Scam sites are often this new.` },
      deadline && dates?.expires && dates.expires < deadline && { code: "expires", message: `This website's registration runs out on ${date(dates.expires)}. If the owner does not renew it, someone else could get it and your money.` },
    ].filter(Boolean);
  }

  /**
   * ready | changed | no-record | unsigned | not-registered | a record problem.
   * DNS trouble is an error, never "unsigned".
   */
  async function inspect(domain) {
    const [state, dates] = await Promise.all([status(domain), registry(hostOf(domain))]);
    return { ...state, warnings: state.status === "not-registered" ? [] : warningsFor(domain, dates), registrationEnds: dates?.expires ?? null };
  }

  async function status(domain) {
    const base = { domain, recordName: paymentName(domain) };
    try {
      const p = await proof(domain);
      const address = readRecord(p.records);
      const failed = (e) => {
        const why = explain(e, contract);
        if (why.code === "failed") throw new ApiError(502, "stellar-down", "Stellar did not answer. Try again.");
        throw new DnsError(why.code, why.message);
      };
      const [checked, seen] = await Promise.all([chain.read(ops.prove(p.links)).catch(failed), chain.read(ops.record(domain)).catch(failed)]);
      const signedAt = Number(checked.signed_at);
      const found = { ...base, address, signedBy: p.zone, signedAt, expiresAt: Number(checked.expires) };
      if (!seen) return { ...found, status: "ready", firstTime: true, settled: false };

      const same = seen.address === address;
      if (!same && signedAt <= Number(seen.signed_at)) throw new DnsError("stale-record", "This domain changed its address recently and the old record is still being served. Try again in a few minutes.");
      const now = Math.floor(Date.now() / 1000);
      const settled = seen.settled || !seen.changed || (now >= seen.ready_at && signedAt >= Number(seen.first_signed) + delay);
      if (same ? settled : seen.trusted === address) return { ...found, status: "ready", firstTime: false, settled: !same || seen.settled, readyAt: Number(seen.ready_at) };
      if (!same) keeper.announce(domain, p.links).catch((e) => console.error("announce", domain, e.message));
      return {
        ...found, status: "changed", previousAddress: seen.trusted ?? (same ? null : seen.address), readyAt: same ? Number(seen.ready_at) : now + delay,
        message: `${domain} changed its payment address recently. Paying it directly is paused in case the website was stolen.`,
      };
    } catch (e) {
      if (!(e instanceof DnsError)) throw e;
      if (e.code === "unreachable" || e.code === "bad-answer") throw new ApiError(502, "dns-down", "The domain's DNS could not be read. Try again.");
      return { ...base, status: e.code, message: e.message, ...(e.code === "unsigned" && { enableDnssec: await guide(domain) }) };
    }
  }

  const view = (p) => ({
    kind: p.kind, domain: p.domain, from: p.sender, number: p.number, token: symbols[p.token] ?? p.token,
    amount: formatAmount(p.amount), status: p.status, to: p.recipient, deadline: p.deadline, createdAt: p.created_at,
    order: p.ref || null, createdTx: p.created_tx, settledAt: p.settled_at, settledTx: p.settled_tx, problem: p.problem,
    release: p.status === "waiting" ? release(p.domain) : null,
  });

  /** Who is about to collect, once their address has settled. */
  function release(domain) {
    const r = store.announced(domain);
    return r ? { to: r.address, readyAt: r.ready_at, changed: !!r.changed } : null;
  }

  function domainOf(text) {
    try { return cleanName(text); } catch (e) { throw bad("bad-domain", e.message); }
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
    const order = cleanOrder(b.order);
    if (order === null) throw bad("bad-order", "An order number can have up to 64 letters, numbers, spaces and . _ # : + -");
    if (b.mode !== "pay" && b.mode !== "hold") throw bad("bad-mode", 'mode must be "pay" or "hold".');

    const state = await inspect(domain);
    let op, deadline;
    if (b.mode === "pay") {
      if (state.status !== "ready") throw new ApiError(409, state.status, state.message, { domain: state });
      op = ops.pay(from, domain, token, amount, state.address, (await proof(domain)).links, order);
    } else {
      if (state.status === "ready") throw new ApiError(409, "already-ready", "This domain can be paid right now.", { domain: state });
      // Anyone could register a free name later and take the money.
      if (state.status === "not-registered") throw new ApiError(409, state.status, state.message, { domain: state });
      const wait = b.waitSeconds;
      if (!Number.isInteger(wait) || wait < delay + 600 || wait > MONTH - 600) throw bad("bad-deadline", `waitSeconds must be between ${delay + 600} and ${MONTH - 600} (just under 30 days).`);
      deadline = Math.floor(Date.now() / 1000) + wait;
      op = ops.hold(from, domain, token, amount, BigInt(deadline), order);
    }
    const warnings = warningsFor(domain, { registered: null, ...(await registry(hostOf(domain))) }, deadline);
    if (warnings.length && b.confirm !== true) throw new ApiError(409, "confirm", "Check this website before you pay.", { warnings });
    try {
      const signThis = from[0] === "C" ? { approval: await chain.approval(from, op) } : { xdr: await chain.prepare(from, op) };
      return { mode: b.mode, ...signThis, from, domain, token: b.token, amount: formatAmount(amount), to: state.address ?? null, deadline: deadline ?? null, order };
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
    if (!call || !["pay", "hold", "cancel"].includes(call.fn)) throw bad("bad-transaction", "Only Loaf payments can be sent here.");
    if (!call.tx.signatures.length) throw bad("unsigned-transaction", "The payment has not been signed.");
    return report(await chain.submit(call.tx), call.fn, call.args[4]);
  }

  /** The approval itself says what to pay, so nothing else in the request is believed. */
  async function submitApproval(encoded) {
    const a = typeof encoded === "string" && readApproval(encoded, contract);
    if (!a || (a.mode !== "cancel" && domainOf(a.domain) !== a.domain)) throw bad("bad-transaction", "Only Loaf payments can be sent here.");
    if (!a.signed) throw bad("unsigned-transaction", "The payment has not been signed.");
    const now = Math.floor(Date.now() / 1000);
    let op = null;
    if (!store.sponsored(a.id)) {
      if (store.sponsoredSince(now - 3600) >= perHour) throw new ApiError(429, "slow-down", "Loaf has covered too many fees this hour. Try again later.");
      if (a.mode === "cancel") op = ops.cancel(a.from, a.number);
      else if (a.mode === "hold") op = ops.hold(a.from, a.domain, a.token, a.amount, a.deadline, a.order);
      else {
        const p = await proof(a.domain).catch((e) => { throw new ApiError(e.code === "unreachable" ? 502 : 409, e.code ?? "failed", e.message); });
        op = ops.pay(a.from, a.domain, a.token, a.amount, a.to, p.links, a.order);
      }
    }
    try {
      const r = await chain.sponsor({ op, entry: a.entry, find: () => store.sponsored(a.id), save: (x) => store.saveSponsored(a.id, x, now) });
      return report(r, a.mode, a.to);
    } catch (e) {
      throw e instanceof ApiError ? e : chainError(e);
    }
  }

  function report(r, mode, to) {
    const out = { hash: r.hash, status: r.status, explorer: `${network.explorer}/tx/${r.hash}` };
    if (r.status === "success") return { ...out, ...(mode === "hold" && { number: r.value }), ...(mode === "pay" && { to }) };
    if (r.status === "unknown") return { ...out, message: "Stellar has not confirmed this yet. Send the same signed payment again to check; it cannot be charged twice." };
    const why = /txBadAuth/i.test(r.error.message) ? { code: "bad-signature", message: "The signature does not belong to the sending account." }
      : /txBadSeq|txTooLate/i.test(r.error.message) ? { code: "out-of-date", message: "This payment went out of date. Prepare it again." } : explain(r.error, contract);
    throw new ApiError(409, why.code, why.message, out);
  }

  async function cancel(p) {
    if (p.status !== "waiting") throw new ApiError(409, "not-found", "That payment was already collected or returned.");
    const op = ops.cancel(p.sender, p.number);
    try {
      return { mode: "cancel", number: p.number, ...(p.sender[0] === "C" ? { approval: await chain.approval(p.sender, op) } : { xdr: await chain.prepare(p.sender, op) }) };
    } catch (e) {
      throw chainError(e);
    }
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
    return { hash: r.hash ?? null, status: r.status, ...(r.readyAt && { readyAt: r.readyAt }), payment: view(store.payment(p.sender, p.number)) };
  }

  const sums = (rows) => Object.fromEntries(Object.entries(rows.reduce((t, p) => {
    const k = symbols[p.token] ?? p.token;
    return { ...t, [k]: (t[k] ?? 0n) + BigInt(p.amount) };
  }, {})).map(([k, v]) => [k, formatAmount(v)]));

  /** What a shop needs to ship an order. The payer chooses the amount, so the shop must compare `received` with its price. */
  function orderState(domain, text) {
    const order = cleanOrder(text);
    if (!order) throw bad("bad-order", "Unreadable order number.");
    const rows = store.byOrder(domain, order);
    return { domain, order, received: sums(rows.filter((p) => p.status === "paid" || p.status === "claimed")), waiting: sums(rows.filter((p) => p.status === "waiting")), payments: rows.map(view) };
  }

  function unclaimed() {
    const by = new Map();
    for (const p of store.unclaimed(Math.floor(Date.now() / 1000))) by.set(p.domain, [...(by.get(p.domain) ?? []), p]);
    return [...by].map(([domain, rows]) => ({ domain, waiting: sums(rows), payments: rows.length, nextReturn: Math.min(...rows.map((p) => p.deadline)) }))
      .sort((x, y) => y.payments - x.payments).slice(0, 50);
  }

  /** For other apps: does this website really publish this address, and has it settled? */
  async function verify(domain, address) {
    if (!S.StrKey.isValidEd25519PublicKey(address) && !S.StrKey.isValidContract(address)) throw bad("bad-address", "That is not a Stellar address.");
    const s = await inspect(domain);
    const match = s.address === address;
    return { domain, address, match, safe: match && s.status === "ready" && s.settled && !s.warnings.length, status: s.status, settled: s.settled ?? false, warnings: s.warnings };
  }

  /** The owner's page calls this once the record is live, so the address settles before anyone needs it. */
  async function announce(domain) {
    const s = await inspect(domain);
    if (s.status !== "ready" || !s.firstTime) return s;
    try {
      const r = await keeper.announce(domain, (await proof(domain)).links);
      return { ...(await inspect(domain)), announcedTx: r.hash };
    } catch (e) {
      throw e.message.startsWith("too many") ? new ApiError(429, "slow-down", "Loaf is busy. Try again in a while.") : chainError(e);
    }
  }

  const routes = [
    ["GET", /^\/health$/, async () => {
      const [ledger, balance] = await Promise.all([chain.latest(), chain.read(new S.Contract(network.tokens.XLM).call("balance", new S.Address(chain.relayer).toScVal()))]);
      const lag = ledger - keeper.status.ledger;
      return { ok: lag < 60 && !keeper.status.error, network: network.name, contract, ledger, indexedLedger: keeper.status.ledger, keeperError: keeper.status.error, historyGap: keeper.status.gap, relayer: chain.relayer, relayerXlm: formatAmount(balance) };
    }],
    ["GET", /^\/config$/, () => ({ network: network.name, passphrase: network.passphrase, rpc: network.rpc, explorer: network.explorer, contract, tokens: network.tokens, settleSeconds: delay })],
    ["GET", /^\/domains\/([^/]+)$/, (m) => inspect(domainOf(m[1])), "lookup"],
    ["GET", /^\/domains\/([^/]+)\/payments$/, (m) => ({ payments: store.byDomain(domainOf(m[1])).map(view) })],
    ["GET", /^\/accounts\/([^/]+)\/payments$/, (m) => ({ payments: store.bySender(sender(m[1])).map(view) })],
    ["GET", /^\/domains\/([^/]+)\/orders\/([^/]+)$/, (m) => orderState(domainOf(m[1]), m[2])],
    ["GET", /^\/domains\/([^/]+)\/verify\/([^/]+)$/, (m) => verify(domainOf(m[1]), m[2]), "lookup"],
    ["POST", /^\/domains\/([^/]+)\/announce$/, (m) => announce(domainOf(m[1])), "relay"],
    ["GET", /^\/unclaimed$/, () => ({ domains: unclaimed() })],
    ...(demo ? [
      ["POST", /^\/demo\/shops$/, (_, __, who) => demo.lease(who), "relay"],
      ["POST", /^\/demo\/shops\/([0-9a-f]{24})\/(steal|pay|restore)$/, (m) => demo.act(m[1], m[2]), "relay"],
    ] : []),
    ["GET", /^\/activity$/, () => ({ payments: store.recent(20).map(view) })],
    ["POST", /^\/payments$/, (_, b) => prepare(b), "lookup"],
    ["POST", /^\/transactions$/, (_, b) => submit(b), "relay"],
    ["GET", /^\/payments\/([^/]+)\/([^/]+)$/, (m) => view(held(m[1], m[2]))],
    ["POST", /^\/payments\/([^/]+)\/([^/]+)\/(claim|refund)$/, (m) => settle(held(m[1], m[2]), m[3]), "relay"],
    ["POST", /^\/payments\/([^/]+)\/([^/]+)\/cancel$/, (m) => cancel(held(m[1], m[2])), "lookup"],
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
      send(200, await route[2](route[1].exec(path), req.method === "POST" ? await body(req) : null, caller(req)));
    } catch (e) {
      if (e.demo) return send(409, { error: { code: "demo", message: e.message } });
      if (e instanceof ApiError) return send(e.status, { error: { code: e.code, message: e.message }, ...e.extra });
      console.error(req.method, req.url, e);
      send(/timed out|fetch failed/i.test(e.message) ? 502 : 500, { error: { code: "server", message: "Something went wrong on our side. Try again." } });
    }
  });
}
