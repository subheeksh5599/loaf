import { useEffect, useRef, useState } from "react";
import { short } from "./api.js";
import { Loaf } from "./Loaf.jsx";
import { Payments, usePayments } from "./Payments.jsx";
import { go, Link } from "./router.jsx";
import { useDomain } from "./useDomain.js";

/** Slides a section into place the first time it is seen. It is visible either way. */
function Rise({ className = "", children }) {
  const ref = useRef(null);
  useEffect(() => {
    const seen = new IntersectionObserver(([e]) => { if (e.isIntersecting) { e.target.classList.add("in"); seen.disconnect(); } }, { rootMargin: "0px 0px -12% 0px" });
    seen.observe(ref.current);
    return () => seen.disconnect();
  }, []);
  return <section ref={ref} className={`rise ${className}`}>{children}</section>;
}

const Shot = ({ name, alt }) => <img className="shot" src={`/shots/${name}.webp`} alt={alt} width="1200" height="800" loading="lazy" />;

export function Landing() {
  const [text, setText] = useState("");
  const d = useDomain(text);
  const s = d.info?.status;
  const latest = usePayments("/activity");
  const risky = d.info?.warnings?.[0];
  const tone = risky || s === "changed" ? "stop" : s === "ready" ? "ready" : s === "not-registered" ? "stop" : s ? "wait" : "plain";
  const status = d.loading ? "Checking…" : d.error ? "Could not check" : risky?.similarTo ? `Not ${risky.similarTo}` : risky ? "Check this one twice" : s === "changed" ? "Address just changed" : s === "ready" ? `Pays ${short(d.info.address)}` : s === "not-registered" ? "Does not exist" : s ? "Your money can wait for them" : "Type a website";
  return (
    <div className="landing">
      <header><Link to="/" className="brand">Loaf</Link><Link to="/app" className="button">Open the app</Link></header>
      <main>
        <section className="hero">
          <div>
            <h1>Pay a website.</h1>
            <p className="lead">Type its name instead of a 56-character address. The money goes to the address its owner published, and nowhere else.</p>
            <form className="ask" onSubmit={(e) => { e.preventDefault(); if (s !== "not-registered") go(d.name ? `/app?to=${d.name}` : "/app"); }}>
              <input aria-label="Website to pay" value={text} onChange={(e) => setText(e.target.value)} placeholder="yourshop.com" autoCapitalize="none" autoCorrect="off" spellCheck="false" inputMode="url" maxLength="253" />
              <button className="main" disabled={s === "not-registered"}>Pay it</button>
            </form>
          </div>
          <Loaf domain={d.name ?? text} tone={tone} status={status} />
        </section>

        <Rise className="split">
          <div>
            <h2>Steal the domain. You still don't get paid.</h2>
            <p>When a website's address changes, the contract stops direct payments until the new one has stayed published. The owner's old address works again the moment they take the domain back.</p>
            <Link to="/app/steal" className="button">Steal a shop</Link>
          </div>
          <Shot name="steal" alt="Loaf refusing a payment to a shop whose address was just changed" />
        </Rise>

        <Rise className="split flip">
          <div>
            <h2>They haven't joined? The money waits.</h2>
            <p>Leave it for up to 30 days. When the owner adds their address, it is sent to them. You can take it back until then, and it returns by itself if they never do.</p>
            <Link to="/app" className="button">Send a payment</Link>
          </div>
          <Shot name="pay" alt="Leaving money for a website that has not joined Loaf yet" />
        </Rise>

        <Rise className="split">
          <div>
            <h2>Edit circle.com's record. See if it works.</h2>
            <p>Open its real, signed records and write in your own address. The contract on Stellar checks the signature itself, and refuses.</p>
            <Link to="/app/fake" className="button">Fake a record</Link>
          </div>
          <Shot name="fake" alt="Loaf refusing an edited record for circle.com" />
        </Rise>

        <Rise className="owner">
          <h2>Own a domain? Make it your payment address.</h2>
          <div><p>Add one line to your domain, and anyone can pay you by typing your website. There is no new name to buy. Make payment links with your order numbers, or put a pay button on your site.</p>
            <Link to="/app/get-paid" className="button">Get paid by name</Link></div>
        </Rise>

        <Rise className="latest">
          <Payments title="Latest payments" empty="No payments yet." data={{ ...latest, list: latest.list?.slice(0, 4) }} />
          <Link to="/app/payments">See all payments</Link>
        </Rise>
      </main>
      <footer><span>Loaf runs on Stellar testnet. The money is test money.</span><span><a href="https://youtu.be/6eboJjsPm7s" target="_blank" rel="noreferrer">Watch the demo</a> &nbsp; <Link to="/app/build">Build with Loaf</Link></span></footer>
    </div>
  );
}
