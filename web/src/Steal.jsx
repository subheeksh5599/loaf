import { useRef, useState } from "react";
import practice from "../../deployments/demo.json";
import { api, short, txUrl, when } from "./api.js";
import { Loaf } from "./Loaf.jsx";

// Kept while the visitor looks at other pages.
let kept = { shop: null, log: [], stolen: false };

/** A shop anyone may steal. Every step is a real transaction on a practice contract. */
export default function Steal() {
  const [{ shop, log, stolen }, show] = useState(kept);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const lock = useRef(false);
  const set = (next) => show((kept = { ...kept, ...next }));
  const say = (tone, title, text, hash) => set({ log: [{ tone, title, text, hash }, ...kept.log] });

  const run = (name, fn) => async () => {
    if (lock.current) return;
    lock.current = true;
    setBusy(name);
    setError(null);
    try { await fn(); } catch (e) {
      setError(e.message);
      if (/ran out/.test(e.message)) set({ shop: null, stolen: false, log: [] });
    }
    lock.current = false;
    setBusy(null);
  };
  const act = (what) => api(`/demo/shops/${kept.shop.id}/${what}`, {});

  const open = run("open", async () => set({ shop: await api("/demo/shops", {}), log: [], stolen: false }));
  const steal = run("steal", async () => {
    const r = await act("steal");
    set({ stolen: true });
    say("bad", "You control the domain.", `Its signed record now says ${short(r.address)}, which is yours. The contract saw the change.`, r.hash);
  });
  const pay = run("pay", async () => {
    const r = await act("pay");
    if (r.paid) say("good", `The owner got ${kept.shop.price}.`, `Paid to ${short(r.to)}.`, r.hash);
    else if (r.refused) say("stop", "Payment refused. You got nothing.", `The contract won't pay a changed address until it has stayed published for ${Math.round(kept.shop.settleSeconds / 60)} minutes.`);
    else say("stop", "Not confirmed yet.", "Stellar is slow right now. Look at the transaction before trying again.", r.hash);
  });
  const restore = run("restore", async () => {
    const r = await act("restore");
    set({ stolen: false });
    say("good", "The owner is back.", `The old address ${short(r.address)} works again at once, with no wait.`, r.hash);
  });

  return (
    <section className="page">
      <div>
        <h1>Steal a shop</h1>
        <p className="lead">Break into a shop's domain and point its payments at yourself. Then watch a customer try to pay.</p>
        <div className="order">
          {!shop ? <button className="main" onClick={open} disabled={!!busy}>{busy ? "Opening…" : "Open a practice shop"}</button> : (
            <>
              <dl className="facts">
                <dt>Shop</dt><dd>{shop.shop}</dd>
                <dt>Owner's address</dt><dd className="mono">{short(shop.owner)}</dd>
                <dt>Your address</dt><dd className="mono">{short(shop.thief)}</dd>
                <dt>Its record says</dt><dd className="mono">{short(stolen ? shop.thief : shop.owner)}</dd>
              </dl>
              {stolen
                ? <button className="second" onClick={restore} disabled={!!busy}>{busy === "restore" ? "Putting it back…" : "Let the owner take it back"}</button>
                : <button className="second" onClick={steal} disabled={!!busy}>{busy === "steal" ? "Changing the record…" : "Break in and change the address"}</button>}
              <button className="main" onClick={pay} disabled={!!busy}>{busy === "pay" ? "Paying…" : `Pay ${shop.price} as a customer`}</button>
            </>
          )}
          {error && <p className="bad" role="alert">{error}</p>}
          <div className="log" role="status">
            {log.map((l, i) => (
              <div key={log.length - i} className={l.tone === "good" ? "receipt" : l.tone === "stop" ? "refused" : "note"}>
                <p><b>{l.title}</b> {l.text} {l.hash && <a href={txUrl(l.hash)} target="_blank" rel="noreferrer">See it on Stellar</a>}</p>
              </div>
            ))}
          </div>
        </div>
        <p className="muted small">Practice shops use our own practice DNS, because we can't break into a real one. The transactions are real, and <a href={shop?.explorer ?? `https://stellar.expert/explorer/testnet/contract/${practice.contract}`} target="_blank" rel="noreferrer">the contract</a> runs the same code as the public one.{shop && ` This shop is yours until ${when(shop.until)}.`}</p>
      </div>
      <Loaf domain={shop?.shop ?? "a practice shop"} tone={!shop ? "plain" : log[0]?.tone === "stop" ? "stop" : stolen ? "wait" : "ready"} status={!shop ? "Waiting for a thief" : log[0]?.title.startsWith("Payment refused") ? "Payment refused" : stolen ? "Address just changed" : `Pays ${short(shop.owner)}`} />
    </section>
  );
}
