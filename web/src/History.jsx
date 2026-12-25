import { useState } from "react";
import { ConnectButtons } from "./Account.jsx";
import { Payments, usePayments } from "./Payments.jsx";
import { useAccount } from "./wallet.js";

export function History() {
  const account = useAccount();
  const [all, setAll] = useState(!account);
  const mine = usePayments(!all && account ? `/accounts/${account.address}/payments` : null);
  const latest = usePayments(all ? "/activity" : null);
  return (
    <div className="page wide">
      <h1>Payments</h1>
      <div className="tabs" role="group" aria-label="Which payments">
        <button aria-pressed={!all} onClick={() => setAll(false)}>Yours</button>
        <button aria-pressed={all} onClick={() => setAll(true)}>Everyone's</button>
      </div>
      {all ? <Payments empty="No payments yet." data={latest} />
        : account ? <Payments empty="Nothing sent from this account yet." data={mine} mine />
          : <div className="narrow"><p>Connect to see what you sent.</p><ConnectButtons /></div>}
    </div>
  );
}
