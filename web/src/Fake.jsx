import { useEffect, useRef, useState } from "react";
import * as S from "@stellar/stellar-sdk";
import deployment from "../../deployments/testnet.json";
import { buildProof, cleanDomain, editTxt, readTxt } from "../../lib/dns.mjs";
import { calls, explain, NETWORKS } from "../../lib/loaf.mjs";
import { when } from "./api.js";
import { Loaf } from "./Loaf.jsx";

const { passphrase, rpc, explorer } = NETWORKS.testnet;
const { contract } = deployment;
const THIEF = S.Keypair.random().publicKey();

/** Asks the live contract directly. Loaf's server is not involved. */
async function ask(links) {
  const source = new S.Account(S.Keypair.random().publicKey(), "0");
  const tx = new S.TransactionBuilder(source, { fee: "100", networkPassphrase: passphrase }).addOperation(calls(contract).prove(links)).setTimeout(60).build();
  const r = await new S.rpc.Server(rpc).simulateTransaction(tx);
  if (r.error) {
    const why = explain(new Error(r.error), contract);
    return { ok: false, why: why.code === "bad-proof" ? "The signature doesn't match this text." : "The contract rejected the proof." };
  }
  return { ok: true, until: Number(S.scValToNative(r.result.retval).expires) };
}

export default function Fake() {
  const [domain, setDomain] = useState("circle.com");
  const [real, setReal] = useState(null);
  const [lines, setLines] = useState([]);
  const [verdict, setVerdict] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState("load");
  const round = useRef(0);

  async function load(name) {
    const id = ++round.current;
    setBusy("load"); setVerdict(null); setError(null); setReal(null);
    try {
      const clean = cleanDomain(name);
      const { links } = await buildProof(clean);
      if (id !== round.current) return;
      const texts = readTxt(links.at(-1).next).map((r) => r.text);
      setReal({ name: clean, links, texts });
      setLines(texts);
    } catch (e) {
      if (id !== round.current) return;
      setError(e.code === "no-record" ? "This website is signed, but has no text records to edit. Try another." : e.code === "unsigned" ? `${e.message} The contract would refuse it. Try another.` : e.message);
    }
    setBusy(null);
  }
  useEffect(() => { load("circle.com"); }, []);

  const changed = lines.findIndex((l, i) => l !== real?.texts[i]);
  const edit = (i, v) => { setLines(real.texts.map((t, j) => (j === i ? v : t))); setVerdict(null); };

  async function submit() {
    setBusy("ask"); setVerdict(null); setError(null);
    try {
      const links = real.links.slice();
      if (changed >= 0) links[links.length - 1] = { ...links.at(-1), next: editTxt(links.at(-1).next, changed, lines[changed]) };
      setVerdict(await ask(links));
    } catch { setError("Stellar did not answer. Try again."); }
    setBusy(null);
  }

  return (
    <section className="hero">
      <div>
        <h1>Try to fake it.</h1>
        <p className="lead">These are the real records of {real?.name ?? "a real website"}, signed by its owner. Change anything and see if the contract believes you.</p>
        <form className="order" onSubmit={(e) => { e.preventDefault(); load(domain); }}>
          <label>Website
            <span className="join"><input value={domain} onChange={(e) => setDomain(e.target.value)} autoCapitalize="none" autoCorrect="off" spellCheck="false" maxLength="253" /><button className="second" disabled={!!busy}>Load</button></span>
          </label>
          {busy === "load" && <p className="muted">Reading its signed records…</p>}
          {real && <fieldset><legend>Signed text</legend>
            {lines.map((l, i) => <input key={i} className={i === changed ? "mono edited" : "mono"} value={l} onChange={(e) => edit(i, e.target.value)} aria-label={`Record ${i + 1}`} spellCheck="false" />)}
          </fieldset>}
          {real && <div className="row">
            <button type="button" className="second" onClick={() => edit(0, `v=loaf1 addr=${THIEF}`)} disabled={!!busy}>Write in a thief's address</button>
            <button type="button" className="second" onClick={() => { setLines(real.texts); setVerdict(null); }} disabled={!!busy || changed < 0}>Undo</button>
          </div>}
          {real && <button type="button" className="main" onClick={submit} disabled={!!busy}>{busy === "ask" ? "Asking the contract…" : changed < 0 ? "Check the real record" : "Submit the fake"}</button>}
          {verdict && <div className={verdict.ok ? "receipt" : "refused"} role="status">
            <p><b>{verdict.ok ? "Accepted." : "Refused."}</b> {verdict.ok ? `${real.name} really signed this. Good until ${when(verdict.until)}.` : verdict.why}</p>
            <p><a href={`${explorer}/contract/${contract}`} target="_blank" rel="noreferrer">The contract that decided</a></p></div>}
          {error && <p className="bad" role="alert">{error}</p>}
        </form>
      </div>
      <Loaf domain={real?.name ?? domain} tone={!verdict ? "plain" : verdict.ok ? "ready" : "stop"} status={!verdict ? (changed < 0 ? "Untouched" : "Edited by you") : verdict.ok ? "Real" : "Fake"} />
    </section>
  );
}
