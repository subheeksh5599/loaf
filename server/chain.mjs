import * as S from "@stellar/stellar-sdk";

export const withTimeout = (p, ms, what) => {
  let t;
  return Promise.race([p, new Promise((_, no) => (t = setTimeout(() => no(new Error(`${what} timed out`)), ms)))]).finally(() => clearTimeout(t));
};

/**
 * Finds which contract raised an error. Tokens reuse the same small numbers as Loaf,
 * so a bare "#13" says nothing without its origin.
 */
export function failure(message, events = []) {
  const e = new Error(message);
  for (const d of events) {
    try {
      const event = (typeof d === "string" ? S.xdr.DiagnosticEvent.fromXDR(d, "base64") : d).event();
      const { topics, data } = { topics: event.body().v0().topics(), data: event.body().v0().data() };
      if (topics[0].switch().name !== "scvSymbol" || topics[0].sym().toString() !== "error") continue;
      const err = topics[1].error();
      if (err.switch().name !== "sceContract") continue;
      e.number = err.contractCode();
      e.origin = event.contractId() ? S.StrKey.encodeContract(event.contractId()) : null;
      e.detail = JSON.stringify(S.scValToNative(data), (_, v) => (typeof v === "bigint" ? String(v) : v));
      break;
    } catch { /* not an error event */ }
  }
  return e;
}

/** All Stellar access. The relayer key pays fees for claims and refunds; it never holds users' money. */
export function createChain({ rpc, passphrase, relayer }) {
  const server = new S.rpc.Server(rpc);
  const key = S.Keypair.fromSecret(relayer);
  const reader = new S.Account(S.Keypair.random().publicKey(), "0");
  const tx = (source, op) =>
    new S.TransactionBuilder(source, { fee: "200000", networkPassphrase: passphrase }).addOperation(op).setTimeout(300).build();
  const call = (p, what) => withTimeout(p, 20_000, what);

  async function simulate(t, what) {
    const r = await call(server.simulateTransaction(t), what);
    if (r.error) throw failure(r.error, r.events);
    return r;
  }
  const read = async (op) => S.scValToNative((await simulate(tx(new S.Account(reader.accountId(), "0"), op), "Stellar read")).result.retval);

  async function prepare(from, op) {
    const account = await call(server.getAccount(from), "Stellar account lookup");
    const t = tx(account, op);
    return S.rpc.assembleTransaction(t, await simulate(t, "Stellar simulation")).build().toXDR();
  }

  /** Resolves to success, failed or unknown. Sending the same transaction twice is harmless. */
  async function submit(signed) {
    const hash = signed.hash().toString("hex");
    const sent = await call(server.sendTransaction(signed), "Stellar submission");
    if (sent.status === "ERROR") return { hash, status: "failed", error: new Error(sent.errorResult?.result().switch().name ?? "rejected") };
    if (sent.status === "TRY_AGAIN_LATER") return { hash, status: "unknown" };
    return outcome(hash);
  }

  async function outcome(hash) {
    for (let i = 0; i < 25; i++) {
      const r = await call(server.getTransaction(hash), "Stellar result").catch(() => null);
      if (r?.status === "SUCCESS") return { hash, status: "success", value: r.returnValue ? S.scValToNative(r.returnValue) : null };
      if (r?.status === "FAILED") {
return { hash, status: "failed", error: failure("failed", r.diagnosticEventsXdr) };
      }
      await new Promise((r) => setTimeout(r, 1200));
    }
    return { hash, status: "unknown" };
  }

  // One relayed transaction at a time, so sequence numbers never collide.
  let queue = Promise.resolve();
  const relay = (op) => {
    const run = queue.then(async () => {
      const signed = S.TransactionBuilder.fromXDR(await prepare(key.publicKey(), op), passphrase);
      signed.sign(key);
      return submit(signed);
    });
    queue = run.catch(() => {});
    return run;
  };

  return {
    server, read, prepare, submit, relay, relayer: key.publicKey(),
    // Not getLatestLedger: it decodes every transaction in the ledger, and one deeply nested stranger's transaction makes it throw.
    latest: async () => (await call(server.getHealth(), "Stellar status")).latestLedger,
    events: (q) => call(server.getEvents(q), "Stellar events"),
  };
}
