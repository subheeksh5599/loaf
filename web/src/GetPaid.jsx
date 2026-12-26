import { useEffect, useState } from "react";
import deployment from "../../deployments/testnet.json";
import { api, isAddress, short, when } from "./api.js";
import { Copy } from "./Copy.jsx";
import { Loaf } from "./Loaf.jsx";
import { Payments, usePayments } from "./Payments.jsx";
import { ShopTools } from "./ShopTools.jsx";
import { useDomain } from "./useDomain.js";
import { useAccount } from "./wallet.js";

const minutes = Math.ceil(deployment.settleSeconds / 60);

export function GetPaid() {
  const account = useAccount();
  const [text, setText] = useState(new URLSearchParams(location.search).get("domain") ?? "");
  const [typed, setTyped] = useState(null);
  const [note, setNote] = useState(null);
  const [busy, setBusy] = useState(false);
  const address = (typed ?? account?.address ?? "").trim();
  const d = useDomain(text);
  const s = d.info?.status;
  const data = usePayments(d.name && d.info ? `/domains/${d.name}/payments` : null, s);
  const waiting = data.list?.filter((p) => p.status === "waiting" && p.deadline > Date.now() / 1000) ?? [];
  const sums = Object.entries(waiting.reduce((t, p) => ({ ...t, [p.token]: (t[p.token] ?? 0) + Number(p.amount) }), {})).map(([k, v]) => `${Number(v.toFixed(7))} ${k}`).join(" and ");
  const live = s === "ready" || s === "changed";
  const signed = s && !["unsigned", "not-registered"].includes(s);

  // Keeps looking while the owner edits their DNS in another tab.
  useEffect(() => {
    if (!s || s === "ready" || s === "not-registered") return;
    const t = setInterval(() => document.visibilityState === "visible" && d.again(), 25000);
    return () => clearInterval(t);
  }, [s, d.again]);

  // The settling time starts when the address is first put on record, so do it as soon as the owner's record is live.
  async function register() {
    setBusy(true);
    setNote(null);
    try {
      const r = await api(`/domains/${d.name}/announce`, {});
      setNote(r.firstTime ? "Stellar is slow right now. Try again in a minute." : null);
      d.again();
    } catch (e) { setNote(e.message); }
    setBusy(false);
  }

  async function collect() {
    setBusy(true);
    setNote(null);
    for (const p of waiting) {
      const r = await api(`/payments/${p.from}/${p.number}/claim`, {}).catch((e) => ({ error: e.message }));
      if (r.error) setNote(r.error);
      if (r.status === "settling") {
        setNote(r.readyAt > Date.now() / 1000 ? `Your address is on record. It can collect from ${when(r.readyAt)}.` : "Waiting for your DNS provider to sign the record again. The money then arrives by itself.");
        break;
      }
    }
    await data.load();
    setBusy(false);
  }

  return (
    <>
      <section className="page">
        <div>
          <h1>Get paid by name</h1>
          <p className="lead">Prove the website is yours by adding one line to its DNS. Only someone who controls the domain can do that. Typing a name here changes nothing.</p>
          <form className="order" onSubmit={(e) => e.preventDefault()}>
            <label>Your website
              <input value={text} onChange={(e) => setText(e.target.value)} placeholder="yourshop.com or alice@yourshop.com" autoCapitalize="none" autoCorrect="off" spellCheck="false" inputMode="url" maxLength="253" />
            </label>
            <label>Your Stellar address
              <input className="mono" value={address} onChange={(e) => setTyped(e.target.value)} placeholder="G… or C…" autoCapitalize="characters" autoCorrect="off" spellCheck="false" maxLength="56" aria-invalid={!!address && !isAddress(address)} />
            </label>
            {address && !isAddress(address) && <p className="bad" role="alert">That is not a Stellar address. It has 56 characters and starts with G or C.</p>}
            {d.error && <p className="bad" role="alert">{d.error.message} <button type="button" className="link" onClick={d.again}>Check again</button></p>}
            {s === "not-registered" && <p className="bad" role="alert">{d.info.message} Check the spelling.</p>}
            {s && s !== "not-registered" && (
              <ol className="checks">
                <li className={signed ? "ok" : "todo"}>
                  <b>{signed ? "DNSSEC is on" : "Turn on DNSSEC"}</b>
                  {!signed && <p>{d.info.enableDnssec?.provider && `You use ${d.info.enableDnssec.provider}. `}{d.info.enableDnssec?.step} {d.info.enableDnssec?.url && <a href={d.info.enableDnssec.url} target="_blank" rel="noreferrer">Open their guide</a>}</p>}
                </li>
                <li className={live ? "ok" : "todo"}>
                  <b>{live ? `${s === "changed" ? "Address changed to" : "Payments go to"} ${short(d.info.address)}` : `Prove you control ${d.name}: add this TXT record to its DNS`}</b>
                  {s === "changed" && <p>Payments are paused until at least {when(d.info.readyAt)}. If you did not change it, someone else controls your DNS: fix the record now, and the old address works again at once.</p>}
                  {signed && !["ready", "changed", "no-record"].includes(s) && <p className="bad">{d.info.message}</p>}
                  {live && typed !== null && isAddress(address) && address !== d.info.address && <p>To change it to {short(address)}, replace the record's value:</p>}
                  {(!live || (typed !== null && address !== d.info.address)) && (isAddress(address)
                    ? <>{!live && <Copy label="Name" value={d.info.recordName} />}<Copy label="Value" value={`v=loaf1 addr=${address}`} /></>
                    : !live && <p>Enter your Stellar address above to get the record.</p>)}
                </li>
                {live && s === "ready" && <li className={d.info.settled ? "ok" : "todo"}>
                  <b>{d.info.settled ? "Address settled" : "Let the address settle"}</b>
                  {!d.info.settled && (d.info.firstTime
                    ? <><p>Put it on record once. After {minutes} minutes it can collect waiting money, and nobody can swap it without a pause.</p><button type="button" className="second" onClick={register} disabled={busy}>{busy ? "Putting it on record…" : "Put it on record"}</button></>
                    : <p>On record. It settles by itself soon after {when(d.info.readyAt)}. You can already be paid directly.</p>)}
                </li>}
              </ol>
            )}
            {sums && <div className="receipt"><p><b>{sums} is waiting for {d.name}.</b> {s === "ready" ? `It arrives by itself once your address has been up for ${minutes} minutes.` : `It arrives by itself about ${minutes} minutes after your record is live.`}</p>
              {s === "ready" && <button type="button" className="main" onClick={collect} disabled={busy}>{busy ? "Collecting…" : "Collect it now"}</button>}</div>}
            {note && <p role="status">{note}</p>}
          </form>
        </div>
        <Loaf domain={d.name ?? text} tone={s === "ready" ? "ready" : s === "changed" || s === "not-registered" ? "stop" : s ? "wait" : "plain"} status={d.loading ? "Checking…" : s === "ready" ? "Ready to be paid" : s === "not-registered" ? "Does not exist" : s === "changed" ? "Address just changed" : s === "unsigned" ? "DNSSEC is off" : s ? "Not proven yet" : "Type your website"} />
      </section>
      {s === "ready" && <ShopTools name={d.name} />}
      {d.info && s !== "not-registered" && <Payments title={`Payments to ${d.name}`} empty="No payments to this website yet." data={data} />}
    </>
  );
}
