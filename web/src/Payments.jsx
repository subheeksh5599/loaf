import { useCallback, useEffect, useState } from "react";
import deployment from "../../deployments/testnet.json";
import { api, short, txUrl, when } from "./api.js";
import { PASSPHRASE, sign } from "./wallet.js";

const LABEL = { paid: "Paid", waiting: "Waiting", claimed: "Collected", refunded: "Returned" };

export function usePayments(path, stamp) {
  const [state, setState] = useState({ path: null, list: null, error: null });
  const load = useCallback(async () => {
    try { setState({ path, list: (await api(path)).payments, error: null }); } catch (e) { setState((s) => ({ path, list: s.path === path ? s.list : null, error: e.message })); }
  }, [path]);
  useEffect(() => {
    if (!path) return;
    load();
    const t = setInterval(() => document.visibilityState === "visible" && load(), 12000);
    // A new payment is indexed a few seconds after it is confirmed.
    const soon = stamp ? [3000, 6000, 9000].map((ms) => setTimeout(load, ms)) : [];
    return () => { clearInterval(t); soon.forEach(clearTimeout); };
  }, [load, path, stamp]);
  return state.path === path ? { ...state, load } : { list: null, error: null, load };
}

export function Payments({ title, empty, data, mine }) {
  const [now, setNow] = useState(Date.now() / 1000);
  useEffect(() => { const t = setInterval(() => setNow(Date.now() / 1000), 5000); return () => clearInterval(t); }, []);
  return (
    <section className="payments">
      {title && <h2>{title}</h2>}
      {data.error && !data.list && <p className="bad" role="alert">{data.error}</p>}
      {!data.list && !data.error && <p className="muted">Loading…</p>}
      {data.list?.length === 0 && <p className="muted">{empty}</p>}
      <ul>
        {data.list?.map((p) => (
          <li key={`${p.createdTx}${p.number ?? ""}`}>
            <b className="amount">{p.amount} {p.token}</b>
            <span className="who">to <b>{p.domain}</b><small>{p.order && `Order ${p.order}, `}from {short(p.from)}, {when(p.createdAt)}</small></span>
            <span className={`state ${p.status}`}>
              {LABEL[p.status]}
              {p.status === "waiting" && <small>{now < p.deadline ? `until ${when(p.deadline)}` : "going back now"}</small>}
              {p.status === "waiting" && p.release && now < p.deadline && <small>{p.release.changed ? "New address" : "Address"} {short(p.release.to)}, can collect {now < p.release.readyAt ? `from ${when(p.release.readyAt)}` : "now"}</small>}
              {p.status === "waiting" && p.problem && <small>{p.problem}</small>}
            </span>
            <span className="acts"><a href={txUrl(p.settledTx ?? p.createdTx)} target="_blank" rel="noreferrer">See it on Stellar</a>
              {mine && p.status === "waiting" && <TakeBack payment={p} done={data.load} />}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function TakeBack({ payment, done }) {
  const [state, setState] = useState(null);
  async function run() {
    setState("busy");
    try {
      const [{ assertCancel }, p] = await Promise.all([import("../../lib/loaf.mjs"), api(`/payments/${payment.from}/${payment.number}/cancel`, {})]);
      const tx = assertCancel(p.xdr, { passphrase: PASSPHRASE, contract: import.meta.env.VITE_CONTRACT ?? deployment.contract, from: payment.from, number: payment.number });
      const r = await api("/transactions", { xdr: await sign(tx) });
      setState(r.status === "success" ? "done" : r.message);
      [2000, 6000, 10000].forEach((ms) => setTimeout(done, ms));
    } catch (e) { setState(e.message); }
  }
  if (state === "done") return <small role="status">Taken back</small>;
  return <><button type="button" className="link" onClick={run} disabled={state === "busy"}>{state === "busy" ? "Taking it back…" : "Take it back"}</button>
    {state && state !== "busy" && <small className="bad" role="alert">{state}</small>}</>;
}
