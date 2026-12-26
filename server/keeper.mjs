import * as S from "@stellar/stellar-sdk";
import { buildProof, paymentName, readRecord } from "../lib/dns.mjs";
import { explain, fromWire, readText } from "../lib/loaf.mjs";

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** Follows contract events, delivers waiting money when a domain joins, and refunds it when time runs out. */
export function createKeeper({ chain, store, ops, contract, startLedger, fetcher, log = console.log, checkEvery = 60, announcesPerHour = 60, delay = 600 }) {
  const filters = [{ type: "contract", contractIds: [contract] }];
  const status = { ledger: Number(store.meta("ledger") ?? 0), at: 0, error: null, gap: store.meta("gap") ?? null };

  function apply(e) {
    const [kind, domain, from] = e.topic.map((t) => S.scValToNative(t));
    const v = S.scValToNative(e.value);
    if (kind === "announced") return void store.announce(fromWire(domain), v.address, Number(v.ready_at), v.changed);
    const row = {
      id: e.id, domain: fromWire(domain), from, number: v.number, token: v.token, amount: String(v.amount), to: v.to,
      deadline: Number(v.deadline ?? 0), order: readText(v.order), at: Math.floor(Date.parse(e.ledgerClosedAt) / 1000), tx: e.txHash,
    };
    if (kind === "held") store.held(row);
    else if (kind === "paid") store.paid(row);
    else if (kind === "claimed") store.settle(row, "claimed");
    else if (kind === "refunded") store.settle(row, "refunded");
  }

  async function index() {
    let cursor = store.meta("cursor");
    for (let page = 0; page < 50; page++) {
      let r;
      if (cursor) {
        r = await chain.events({ cursor, filters, limit: 200 });
      } else {
        const { oldestLedger } = await chain.server.getHealth();
        const from = Math.max(startLedger, oldestLedger + 20);
        if (from > startLedger) {
          status.gap = `Events before ledger ${from} are no longer available`;
          store.setMeta("gap", status.gap);
        }
        r = await chain.events({ startLedger: from, filters, limit: 200 });
      }
      store.transaction(() => {
        r.events.forEach(apply);
        store.setMeta("cursor", r.cursor);
        store.setMeta("ledger", r.latestLedger);
      });
      const moved = r.cursor !== cursor;
      cursor = r.cursor;
      status.ledger = r.latestLedger;
      const reached = Number(BigInt(cursor.split("-")[0]) >> 32n);
      if (!moved || (r.events.length < 200 && reached >= r.latestLedger - 1)) break;
    }
    status.at = Date.now();
  }

  /** The contract decides; the index only suggests what to try. */
  async function settle(p, op, what) {
    if (!(await chain.read(ops.waiting(p.sender, p.number)))) return { status: "gone" };
    try {
      const r = await chain.relay(op);
      if (r.status === "failed") throw r.error;
      log(`${what} ${p.domain} ${p.sender.slice(0, 6)}#${p.number}: ${r.status} ${r.hash}`);
      return r;
    } catch (e) {
      const why = explain(e, contract);
      if (why.code !== "not-settled") store.problem(p.sender, p.number, why.message);
      log(`${what} ${p.domain} ${p.sender.slice(0, 6)}#${p.number} refused: ${why.code}`);
      return { status: "failed", ...why };
    }
  }

  const refund = (p) => settle(p, ops.refund(p.sender, p.number), "refund");

  const running = new Map();
  let recent = [];
  /** Puts a new address on record so its settling time starts. One at a time per domain, and capped, because the relayer pays. */
  function announce(domain, links) {
    if (running.has(domain)) return running.get(domain);
    recent = recent.filter((t) => t > Date.now() - 3_600_000);
    if (recent.length >= announcesPerHour) return Promise.reject(new Error("too many announcements this hour"));
    recent.push(Date.now());
    const run = chain.relay(ops.announce(domain, links)).then((r) => {
      if (r.status === "failed") throw r.error;
      log(`announce ${domain}: ${r.status} ${r.hash}`);
      return r;
    }).finally(() => running.delete(domain));
    running.set(domain, run);
    return run;
  }

  /** Finishes settling an address: the contract wants to see it still published after the wait. */
  async function confirm(domain) {
    const now = nowSeconds();
    const { links, records, signedAt } = await buildProof(paymentName(domain), { fetcher });
    const address = readRecord(records);
    const seen = await chain.read(ops.record(domain));
    if (seen?.address === address && !seen.settled && (now < seen.ready_at || signedAt < Number(seen.first_signed) + delay)) return store.markSettled(domain, false, now + 300);
    if (!seen?.settled || seen.address !== address) await announce(domain, links);
    const after = await chain.read(ops.record(domain));
    store.markSettled(domain, after?.settled, now + 300);
  }

  /** Announces if needed, waits for the address to settle, then delivers. The contract enforces all of it. */
  async function claim(p) {
    const { links, records } = await buildProof(paymentName(p.domain), { fetcher });
    const address = readRecord(records);
    let seen = await chain.read(ops.record(p.domain));
    if (!seen || (seen.address !== address && seen.trusted !== address)) {
      await announce(p.domain, links);
      seen = await chain.read(ops.record(p.domain));
    }
    const readyAt = Number(seen?.ready_at ?? 0);
    if (seen && !seen.settled && nowSeconds() < readyAt) return { status: "settling", readyAt };
    const r = await settle(p, ops.claim(p.sender, p.number, links), "claim");
    return r.code === "not-settled" ? { status: "settling", readyAt } : r;
  }

  async function sweep() {
    const now = nowSeconds();
    for (const p of store.overdue(now - 5)) await refund(p);
    for (const { domain } of store.unsettled(now)) await confirm(domain).catch(() => store.markSettled(domain, false, now + 600));
    for (const { domain, tries } of store.due(now)) {
      let ok = true;
      let soon = null;
      try {
        for (const p of store.claimable(domain, now)) {
          const r = await claim(p);
          if (r.status === "failed") ok = false;
          if (r.status === "settling") {
            ok = false;
            soon = r.readyAt > now ? r.readyAt + 2 : null;
            break;
          }
        }
      } catch (e) {
        ok = false; // no record yet, unsigned, or DNS is down: look again later
        if (!e.code) log(`check ${domain}: ${e.message}`);
      }
      // Up to 16 times slower for domains that stay silent.
      store.checked(domain, soon ?? now + checkEvery * (ok ? 1 : 2 ** Math.min(tries, 4)), ok || soon ? 0 : tries + 1);
    }
  }

  let stopped = false;
  let timer;
  async function tick() {
    try {
      await index();
      await sweep();
      // The contract's own rent, so no payer is ever charged for it.
      if (Number(store.meta("extended") ?? 0) < Date.now() - 7 * 86_400_000) {
        const r = await chain.relay(ops.extend());
        if (r.status === "success") store.setMeta("extended", Date.now());
      }
      await index();
      status.error = null;
    } catch (e) {
      status.error = String(e.message).slice(0, 200);
      log(`keeper: ${status.error}`);
    }
    if (!stopped) timer = setTimeout(tick, 5000);
  }
  return { status, index, sweep, claim, refund, announce, confirm, start: tick, stop() { stopped = true; clearTimeout(timer); } };
}
