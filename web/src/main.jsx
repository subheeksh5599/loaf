import "@fontsource-variable/bricolage-grotesque";
import "@fontsource/ibm-plex-mono/400.css";
import "./style.css";
import { Component, lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { Landing } from "./Landing.jsx";
import { usePath } from "./router.jsx";

const Shell = lazy(() => import("./Shell.jsx"));

class Catch extends Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <p className="page bad" role="alert">This page could not load. Refresh to try again.</p> : this.props.children; }
}

function App() {
  const app = usePath().startsWith("/app");
  return <Catch key={app}><Suspense fallback={<p className="page muted">Loading…</p>}>{app ? <Shell /> : <Landing />}</Suspense></Catch>;
}

createRoot(document.getElementById("root")).render(<StrictMode><App /></StrictMode>);
