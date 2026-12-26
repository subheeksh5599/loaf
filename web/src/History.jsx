import { useEffect, useState } from "react";
import { ConnectButtons } from "./Account.jsx";
import { api, when } from "./api.js";
import { Payments, usePayments } from "./Payments.jsx";
import { Link } from "./router.jsx";
import { useAccount } from "./wallet.js";

export function History() {
  const account = useAccount();
  const [tab, setTab] = useState(new URLSearchParams(location.search).get("show") === "waiting" ? "waiting" : account ? "mine" : "all");
  const all = tab === "all";
  const mine = usePayments(tab === "mine" && account ? `/accounts/${account.address}/payments` : null);
  const latest = usePayments(all ? "/activity" : null);
  return (
    <div className="page wide">
      <h1>Payments</h1>
      <div className="tabs" role="group" aria-label="Which payments">
        {[["mine", "Yours"], ["all", "Everyone's"], ["waiting", "Waiting for owners"]].map(([id, label]) => <button key={id} aria-pressed={tab === id} onClick={() => setTab(id)}>{label}</button>)}
      </div>
      {tab === "waiting" ? <Unclaimed /> : all ? <Payments empty="No payments yet." data={latest} />
        : account ? <Payments empty="Nothing sent from this account yet." data={mine} mine />
          : <div className="narrow"><p>Connect to see what you sent.</p><ConnectButtons /></div>}
    </div>
  );
}

/** Websites with money waiting that nobody has collected. */
function Unclaimed() {
  const [list, setList] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { api("/unclaimed").then((r) => setList(r.domains), (e) => setError(e.message)); }, []);
  if (error) return <p className="bad" role="alert">{error}</p>;
  if (!list) return <p className="muted">Loading…</p>;
  if (!list.length) return <p>No money is waiting right now. <Link to="/app">Leave some for a website</Link></p>;
  return (
    <section className="payments"><ul>
      {list.map((d) => (
        <li key={d.domain}><b className="amount">{Object.entries(d.waiting).map(([k, v]) => `${v} ${k}`).join(" + ")}</b>
          <span className="who">{d.domain}</span><small>Next return {when(d.nextReturn)}</small>
          <Link to={`/app/get-paid?domain=${d.domain}`}>This is my website</Link></li>
      ))}
    </ul></section>
  );
}
