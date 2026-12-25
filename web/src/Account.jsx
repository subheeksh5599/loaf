import { useState } from "react";
import { short } from "./api.js";
import { connectWallet, disconnect, useAccount, useTestAccount } from "./wallet.js";

function useConnect() {
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const run = (name, fn) => async () => {
    setBusy(name);
    setError(null);
    try { await fn(); } catch (e) { if (e?.message && !/closed|cancel/i.test(e.message)) setError(e.message); }
    setBusy(null);
  };
  return { busy, error, wallet: run("wallet", connectWallet), test: run("test", useTestAccount) };
}

export function AccountChip() {
  const account = useAccount();
  const c = useConnect();
  if (!account) return <button className="quiet" onClick={c.wallet} disabled={!!c.busy}>Connect wallet</button>;
  return (
    <span className="account">
      <span title={account.address}>{account.kind === "test" ? "Test account" : "Wallet"} {short(account.address)}</span>
      <button className="link" onClick={disconnect}>Disconnect</button>
    </span>
  );
}

export function ConnectButtons() {
  const c = useConnect();
  return (
    <div className="stack">
      <button className="main" onClick={c.wallet} disabled={!!c.busy}>{c.busy === "wallet" ? "Opening…" : "Connect wallet"}</button>
      <button className="second" onClick={c.test} disabled={!!c.busy}>{c.busy === "test" ? "Getting free test money…" : "No wallet? Use a free test account"}</button>
      {c.error && <p className="bad" role="alert">{c.error}</p>}
    </div>
  );
}
