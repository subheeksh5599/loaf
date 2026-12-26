// Shops anyone may steal. Real transactions on Stellar testnet, against a practice contract that trusts
// the practice DNS root. The rules are the public contract's: same code, same waiting time.
import { randomBytes } from "node:crypto";
import { buildProof, paymentName } from "../lib/dns.mjs";
import { calls, explain } from "../lib/loaf.mjs";

const PRICE = 1_000_000n; // 0.1 XLM
const LEASE = 6 * 60;
const seconds = () => Math.floor(Date.now() / 1000);
const refuse = (message) => Object.assign(new Error(message), { demo: true });

/** `chain` relays from the practice customer's account, so it both pays the shop and covers the fees. */
export function createDemo({ chain, contract, dns, owner, thief, token, explorer, store, delay, size = 12, log = console.log }) {
  const ops = calls(contract);
  const shops = new Map(JSON.parse(store.meta("demo-shops") ?? "[]"));
  const save = () => store.setMeta("demo-shops", JSON.stringify([...shops]));
  const tx = (hash) => ({ hash, explorer: `${explorer}/tx/${hash}` });
  const publish = (name, address) => dns.set(name, [`v=loaf1 addr=${address}`]);
  for (const [name, s] of shops) publish(name, s.stolen ? thief : owner);

  const links = async (name) => (await buildProof(paymentName(name), { fetcher: dns.fetcher })).links;
  async function announce(name) {
    const r = await chain.relay(ops.announce(name, await links(name)));
    if (r.status !== "success") throw r.error ?? new Error("not confirmed");
    return r.hash;
  }

  /** Keeps shops ready: each one's real address must settle before a theft means anything. */
  async function tend() {
    const now = seconds();
    while (shops.size < size) shops.set(`shop-${randomBytes(2).toString("hex")}.co.test`, { state: "new" });
    for (const [name, s] of shops) {
      if (s.lease && s.until > now) continue;
      try {
        if (s.lease) {
          // The visitor left. The owner takes the shop back, which the contract accepts at once.
          if (s.stolen) {
            publish(name, owner);
            await announce(name);
          }
          Object.assign(s, { state: "ready", stolen: false, lease: null, until: 0 });
        } else if (s.state === "new") {
          publish(name, owner);
          await announce(name);
          Object.assign(s, { state: "settling", readyAt: seconds() + delay + 12 });
        } else if (s.state === "settling" && now >= s.readyAt) {
          await announce(name);
          s.state = (await chain.read(ops.record(name))).settled ? "ready" : "settling";
        }
      } catch (e) {
        log(`demo ${name}: ${e.message}`);
      }
      save();
    }
  }

  const holders = new Map();
  function lease(visitor = "") {
    const now = seconds();
    if ([...shops].filter(([n, s]) => s.lease && s.until > now && holders.get(n) === visitor).length >= 3) throw refuse("You already have three practice shops open. Wait a few minutes.");
    const free = [...shops].find(([, s]) => s.state === "ready" && !(s.lease && s.until > now) && !s.stolen);
    if (!free) {
      const next = Math.min(...[...shops.values()].map((s) => (s.lease ? s.until : s.readyAt ?? now + delay)));
      throw refuse(`No practice shop is ready right now. The next one is ready in about ${Math.max(1, Math.ceil((next - now) / 60))} min.`);
    }
    const [name, s] = free;
    Object.assign(s, { lease: randomBytes(12).toString("hex"), until: now + LEASE });
    holders.set(name, visitor);
    save();
    return { id: s.lease, shop: name, owner, thief, contract, explorer: `${explorer}/contract/${contract}`, price: "0.1 XLM", settleSeconds: delay, until: s.until };
  }

  async function act(id, what) {
    const [name, s] = [...shops].find(([, x]) => x.lease === id && x.until > seconds()) ?? [];
    if (!s) throw refuse("This practice shop's time ran out. Start again.");
    if (s.busy) throw refuse("One step at a time.");
    s.busy = true;
    try {
      if (what === "pay") {
        const to = s.stolen ? thief : owner;
        try {
          const r = await chain.relay(ops.pay(chain.relayer, name, token, PRICE, to, await links(name), "practice"));
          if (r.status === "failed") throw r.error;
          return { paid: r.status === "success", to, ...tx(r.hash) };
        } catch (e) {
          const why = explain(e, contract);
          if (why.code !== "changed") throw e;
          return { paid: false, refused: why.code, message: why.message, to };
        }
      }
      if (!!s.stolen === (what === "steal")) throw refuse(what === "steal" ? "You already stole it." : "The owner already has it.");
      publish(name, what === "steal" ? thief : owner);
      s.stolen = what === "steal";
      save();
      const hash = await announce(name);
      const seen = await chain.read(ops.record(name));
      return { address: seen.address, settled: seen.settled, readyAt: Number(seen.ready_at), ...tx(hash) };
    } finally {
      delete s.busy;
      save();
    }
  }

  let timer;
  let stopped = false;
  async function loop() {
    await tend().catch((e) => log(`demo: ${e.message}`));
    if (!stopped) timer = setTimeout(loop, 10_000);
  }
  return { lease, act, tend, shops, start: loop, stop() { stopped = true; clearTimeout(timer); } };
}
