import * as S from "@stellar/stellar-sdk";
import { buildProof, paymentName, readRecord } from "../lib/dns.mjs";
import { explain, fromWire } from "../lib/loaf.mjs";

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** Follows contract events, delivers waiting money when a domain joins, and refunds it when time runs out. */
export function createKeeper({ chain, store, ops, contract, startLedger, fetcher, log = console.log, checkEvery = 60 }) {
  const filters = [{ type: "contract", contractIds: [contract] }];
  const status = { ledger: Number(store.meta("ledger") ?? 0), at: 0, error: null, gap: store.meta("gap") ?? null };

  function apply(e) {
    const [kind, domain, from] = e.topic.map((t) => S.scValToNative(t));
    const v = S.scValToNative(e.value);
    const row = {
      id: e.id, domain: fromWire(domain), from, number: v.number, token: v.token, amount: String(v.amount), to: v.to,
      deadline: Number(v.deadline ?? 0), at: Math.floor(Date.parse(e.ledgerClosedAt) / 1000), tx: e.txHash,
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
      store.problem(p.sender, p.number, why.message);
      log(`${what} ${p.domain} ${p.sender.slice(0, 6)}#${p.number} refused: ${why.code}`);
      return { status: "failed", ...why };
    }
  }

  const refund = (p) => settle(p, ops.refund(p.sender, p.number), "refund");
  async function claim(p) {
    const { links, records } = await buildProof(paymentName(p.domain), { fetcher });
    readRecord(records);
    return settle(p, ops.claim(p.sender, p.number, links), "claim");
  }

  async function sweep() {
    const now = nowSeconds();
    for (const p of store.overdue(now - 5)) await refund(p);
    for (const { domain, tries } of store.due(now)) {
      let ok = true;
      try {
        for (const p of store.claimable(domain, now)) ok = (await claim(p)).status !== "failed" && ok;
      } catch (e) {
        ok = false; // no record yet, unsigned, or DNS is down: look again later
        if (!e.code) log(`check ${domain}: ${e.message}`);
      }
      // Up to 16 times slower for domains that stay silent.
      store.checked(domain, now + checkEvery * (ok ? 1 : 2 ** Math.min(tries, 4)), ok ? 0 : tries + 1);
    }
  }

  let stopped = false;
  let timer;
  async function tick() {
    try {
      await index();
      await sweep();
      await index();
      status.error = null;
    } catch (e) {
      status.error = String(e.message).slice(0, 200);
      log(`keeper: ${status.error}`);
    }
    if (!stopped) timer = setTimeout(tick, 5000);
  }
  return { status, index, sweep, claim, refund, start: tick, stop() { stopped = true; clearTimeout(timer); } };
}
