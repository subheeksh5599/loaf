import "@fontsource-variable/bricolage-grotesque";
import "@fontsource/ibm-plex-mono/400.css";
import "./style.css";
import { Component, lazy, StrictMode, Suspense, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { AccountChip } from "./Account.jsx";
import { GetPaid } from "./GetPaid.jsx";
import { Pay } from "./Pay.jsx";

const Fake = lazy(() => import("./Fake.jsx"));
const PAGES = { "/": ["Pay", Pay], "/get-paid": ["Get paid", GetPaid], "/fake": ["Try to fake it", Fake] };

class Catch extends Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <p className="hero bad" role="alert">This page could not load. Refresh to try again.</p> : this.props.children; }
}

function App() {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => { const f = () => setPath(location.pathname); addEventListener("popstate", f); return () => removeEventListener("popstate", f); }, []);
  const go = (to) => (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    history.pushState(null, "", to);
    setPath(to);
    scrollTo(0, 0);
  };
  const known = PAGES[path] ? path : "/";
  const Page = PAGES[known][1];
  return (
    <>
      <header>
        <a className="brand" href="/" onClick={go("/")}>Loaf</a>
        <nav>{Object.entries(PAGES).map(([to, [label]]) => <a key={to} href={to} onClick={go(to)} aria-current={to === known ? "page" : undefined}>{label}</a>)}</nav>
        <AccountChip />
      </header>
      <main><Catch key={known}><Suspense fallback={<p className="hero muted">Loading…</p>}><Page /></Suspense></Catch></main>
      <footer>Loaf runs on Stellar testnet. The money is test money.</footer>
    </>
  );
}

createRoot(document.getElementById("root")).render(<StrictMode><App /></StrictMode>);
