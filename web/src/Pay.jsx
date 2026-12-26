import { useRef, useState } from "react";
import deployment from "../../deployments/testnet.json";
import { api, short, txUrl, when } from "./api.js";
import { ConnectButtons } from "./Account.jsx";
import { Loaf } from "./Loaf.jsx";
import { Link } from "./router.jsx";
import { useDomain } from "./useDomain.js";
import { PASSPHRASE, sign, useAccount } from "./wallet.js";

const CONTRACT = import.meta.env.VITE_CONTRACT ?? deployment.contract;
const WAITS = [[1800, "30 minutes"], [86400, "1 day"], [604800, "7 days"], [2588400, "30 days"]];
const HELD = { "no-record": "Not on Loaf yet", unsigned: "Not on Loaf yet" };
const STEPS = { prepare: "Preparing…", sign: "Waiting for your signature…", send: "Sending…" };

export function Pay() {
  const account = useAccount();
  const query = new URLSearchParams(location.search);
  const [text, setText] = useState(query.get("to") ?? "");
  const [amount, setAmount] = useState(query.get("amount") ?? "1.5");
  const [token, setToken] = useState(query.get("token") === "USDC" ? "USDC" : "XLM");
  const [ref, setRef] = useState(query.get("order") ?? "");
  const asked = useRef(!!query.get("order")).current;
  const [wait, setWait] = useState(604800);
  const [step, setStep] = useState(null);
  const [error, setError] = useState(null);
  const [done, setDone] = useState(null);
  const [checked, setChecked] = useState(null);
  const busy = useRef(false);
  const d = useDomain(text);

  const ready = d.info?.status === "ready";
  const gone = d.info?.status === "not-registered";
  const changed = d.info?.status === "changed";
  const ends = d.info?.registrationEnds;
  const warnings = [...(d.info?.warnings ?? [])];
  if (d.info && !ready && !gone && ends && ends < Date.now() / 1000 + wait) warnings.push({ code: "expires", message: `This website's registration runs out on ${when(ends)}. If the owner does not renew it, someone else could get it and your money.` });
  // Ticking the box covers these warnings for this name, not the next one.
  const seen = `${d.name}:${warnings.map((w) => w.code)}`;
  const blocked = warnings.length > 0 && checked !== seen;
  const good = /^\d{1,12}(\.\d{1,7})?$/.test(amount) && Number(amount) > 0;
  const tone = !d.info ? "plain" : warnings.length ? "stop" : ready ? "ready" : gone || changed ? "stop" : "wait";
  const status = d.loading ? "Checking…" : d.error ? "Could not check" : !d.info ? "Type a website" : ready ? `Pays ${short(d.info.address)}` : gone ? "Does not exist" : changed ? "Address just changed" : HELD[d.info.status] ?? "Record needs fixing";

  async function send(signed, order) {
    setStep("send");
    const r = await api("/transactions", { xdr: signed });
    setDone({ ...order, ...r, signed });
  }

  async function run(fn) {
    if (busy.current) return;
    busy.current = true;
    setError(null);
    try { await fn(); } catch (e) { setError(e.message); if (e.domain) d.again(); }
    busy.current = false;
    setStep(null);
  }

  const pay = () => run(async () => {
    setDone(null);
    setStep("prepare");
    const order = { mode: ready ? "pay" : "hold", from: account.address, domain: d.name, token, amount, order: ref.trim(), confirm: warnings.length > 0 };
    const [{ assertPayment, NETWORKS }, p] = await Promise.all([import("../../lib/loaf.mjs"), api("/payments", { ...order, ...(!ready && { waitSeconds: wait }) })]);
    const tx = assertPayment(p.xdr, { ...order, passphrase: PASSPHRASE, contract: CONTRACT, token: NETWORKS.testnet.tokens[token], to: d.info.address });
    setStep("sign");
    await send(await sign(tx), { ...order, to: p.to, deadline: p.deadline });
  });

  return (
    <>
      <section className="page">
        <div>
          <h1>Pay a website</h1>
          <p className="lead">Type its name. The money goes to the address its owner published, and nowhere else.</p>
          <form className="order" onSubmit={(e) => { e.preventDefault(); if (account && d.info && good && !gone && !blocked) pay(); }}>
            <label>Website
              <input value={text} onChange={(e) => { setText(e.target.value); setDone(null); setError(null); }} placeholder="yourshop.com or alice@yourshop.com" autoCapitalize="none" autoCorrect="off" spellCheck="false" inputMode="url" maxLength="253" />
            </label>
            <div className="row">
              <label>Amount
                <input value={amount} onChange={(e) => setAmount(e.target.value.replace(",", ".").trim())} inputMode="decimal" maxLength="20" aria-invalid={!good} />
              </label>
              <label>Currency
                <select value={token} onChange={(e) => setToken(e.target.value)}><option>XLM</option><option>USDC</option></select>
              </label>
            </div>
            {(asked || ref || ready) && <label>{asked ? "Order number" : "Order number, if the shop gave you one"}
              <input value={ref} onChange={(e) => setRef(e.target.value.replace(/[^\w .#:+-]/g, ""))} readOnly={asked} maxLength="64" />
            </label>}
            {d.info && !ready && !gone && (
              <div className="note">
                {changed
                  ? <p><b>{d.name} just changed its payment address.</b> Paying it directly is paused until at least {when(d.info.readyAt)}, in case the website was stolen. It was {short(d.info.previousAddress) || "another address"}, now it is {short(d.info.address)}. Your money can wait instead, and you can take it back.</p>
                  : <p><b>{d.name} can't be paid directly yet.</b> Your money can wait for them. You can take it back any time before they collect it, and it returns by itself if they don't.</p>}
                <label>Wait for
                  <select value={wait} onChange={(e) => setWait(Number(e.target.value))}>{WAITS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
                </label>
              </div>
            )}
            {ready && d.info.firstTime && !warnings.length && <p className="muted">Nobody has paid {d.name} through Loaf before. Its record is signed and valid.</p>}
            {warnings.length > 0 && !gone && (
              <div className="refused" role="alert">
                {warnings.map((w) => <p key={w.code}><b>{w.message}</b>{w.similarTo && <button type="button" className="link" onClick={() => setText(w.similarTo)}>Go to {w.similarTo}</button>}</p>)}
                <label className="tick"><input type="checkbox" checked={!blocked} onChange={(e) => setChecked(e.target.checked ? seen : null)} />I checked, {d.name} is right</label>
              </div>
            )}
            {gone && <p className="bad" role="alert">{d.info.message} Check the spelling.</p>}
            {d.error && <p className="bad" role="alert">{d.error.message} <button type="button" className="link" onClick={d.again}>Check again</button></p>}
            {!good && <p className="bad" role="alert">Enter an amount above zero.</p>}
            {account ? (
              <button className="main" disabled={!!step || !d.info || !good || gone || blocked}>
                {STEPS[step] ?? (!d.info ? "Type a website to pay" : gone ? "This website does not exist" : `${ready ? "Pay" : "Leave"} ${amount} ${token} ${ready ? "to" : "for"} ${d.name}`)}
              </button>
            ) : <ConnectButtons />}
            {error && <p className="bad" role="alert">{error}</p>}
            {done && <Receipt done={done} retry={() => run(() => send(done.signed, done))} busy={!!step} />}
          </form>
        </div>
        <Loaf domain={d.name ?? text} tone={tone} status={status} cut={done?.status === "success"} />
      </section>
    </>
  );
}

function Receipt({ done, retry, busy }) {
  const [copied, setCopied] = useState(false);
  const sum = `${done.amount} ${done.token}`;
  if (done.status === "unknown") return (
    <div className="note" role="status"><p><b>Not confirmed yet.</b> Checking again can't charge you twice.</p><button type="button" className="second" onClick={retry} disabled={busy}>Check again</button></div>
  );
  const invite = `${sum} is waiting for ${done.domain}. Collect it before ${when(done.deadline ?? 0)}: ${location.origin}/app/get-paid?domain=${done.domain}`;
  return (
    <div className="receipt" role="status">
      <p><b>{done.mode === "pay" ? `Paid ${sum} to ${done.domain}${done.order ? ` for order ${done.order}` : ""}.` : `${sum} is waiting for ${done.domain}.`}</b>{done.mode === "hold" && ` It comes back to you after ${when(done.deadline)}.`}</p>
      <p><a href={txUrl(done.hash)} target="_blank" rel="noreferrer">See it on Stellar</a>
        <Link to="/app/payments">Your payments</Link>
        {done.mode === "hold" && <button type="button" className="link" onClick={() => navigator.clipboard.writeText(invite).then(() => setCopied(true))}>{copied ? "Message copied" : "Copy a message for them"}</button>}</p>
    </div>
  );
}
