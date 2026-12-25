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

/** All Stellar access. The relayer key pays fees for claims, refunds and smart wallet payments; it never holds users' money. */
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
    // Resent after it settled: answer from the ledger, because Stellar's reply to a resend is not reliable.
    const settled = await result(hash);
    if (settled) return settled;
    const sent = await call(server.sendTransaction(signed), "Stellar submission");
    if (sent.status === "ERROR") {
      // A payment that already went through is also rejected when resent. Never report that as a failure.
      const known = await result(hash);
      return known ?? { hash, status: "failed", error: new Error(sent.errorResult?.result().switch().name ?? "rejected") };
    }
    return outcome(hash);
  }

  /** Success, failed, or null when Stellar has no such transaction. Throws if Stellar cannot say. */
  async function result(hash) {
    const r = await call(server.getTransaction(hash), "Stellar result");
    if (r.status === "SUCCESS") return { hash, status: "success", value: r.returnValue ? S.scValToNative(r.returnValue) : null };
    if (r.status === "FAILED") return { hash, status: "failed", error: failure("failed", r.diagnosticEventsXdr) };
    return null;
  }

  async function outcome(hash) {
    for (let i = 0; i < 25; i++) {
      const r = await result(hash).catch(() => null);
      if (r) return r;
      await new Promise((r) => setTimeout(r, 1200));
    }
    return { hash, status: "unknown" };
  }

  // One relayed transaction at a time, so sequence numbers never collide.
  let queue = Promise.resolve();
  const inTurn = (fn) => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };
  const relay = (op) => inTurn(async () => {
    const signed = S.TransactionBuilder.fromXDR(await prepare(key.publicKey(), op), passphrase);
    signed.sign(key);
    return submit(signed);
  });

  /** An unsigned approval for a smart wallet, valid for about 8 minutes. */
  async function approval(from, op) {
    const r = await simulate(tx(new S.Account(key.publicKey(), "0"), op), "Stellar simulation");
    const [entry, ...more] = r.result.auth;
    if (!entry || more.length || S.inspectAuthEntry(entry).address !== from) throw new Error("Unexpected approval");
    entry.credentials().address().signatureExpirationLedger(r.latestLedger + 100);
    return entry.toXDR("base64");
  }

  /**
   * Sends a payment a smart wallet approved; the relayer only pays the fee. The transaction is saved
   * before it is sent, so the same approval always leads back to the same transaction.
   */
  const sponsor = ({ op, entry, find, save, maxFee = 10_000_000 }) => inTurn(async () => {
    const saved = find();
    if (saved) return submit(S.TransactionBuilder.fromXDR(saved, passphrase));
    op.body().invokeHostFunctionOp().auth([entry]);
    // With the approval attached, simulation runs the wallet's own check, so a bad signature costs nothing.
    const signed = S.TransactionBuilder.fromXDR(await prepare(key.publicKey(), op), passphrase);
    if (Number(signed.fee) > maxFee) throw new Error("fee too high");
    signed.sign(key);
    save(signed.toXDR());
    return submit(signed);
  });

  return {
    server, read, prepare, submit, relay, approval, sponsor, relayer: key.publicKey(),
    // Not getLatestLedger: it decodes every transaction in the ledger, and one deeply nested stranger's transaction makes it throw.
    latest: async () => (await call(server.getHealth(), "Stellar status")).latestLedger,
    events: (q) => call(server.getEvents(q), "Stellar events"),
  };
}
