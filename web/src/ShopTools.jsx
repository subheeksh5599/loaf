import { useState } from "react";
import { api } from "./api.js";
import { Code, Copy } from "./Copy.jsx";
import { Payments } from "./Payments.jsx";

const list = (sums) => Object.entries(sums).map(([k, v]) => `${v} ${k}`).join(" and ");

/** Payment links and order lookup, for a website that can be paid. */
export function ShopTools({ name }) {
  const [amount, setAmount] = useState("5");
  const [token, setToken] = useState("USDC");
  const [order, setOrder] = useState("");
  const [found, setFound] = useState(null);
  const [error, setError] = useState(null);
  const query = new URLSearchParams({ to: name, ...(amount && { amount, token }), ...(order.trim() && { order: order.trim() }) });
  const attrs = [["to", name], ...(amount ? [["amount", amount], ["token", token]] : []), ...(order.trim() ? [["order", order.trim()]] : [])];

  async function look(e) {
    e.preventDefault();
    setError(null); setFound(null);
    try { setFound(await api(`/domains/${name}/orders/${encodeURIComponent(order.trim())}`)); } catch (x) { setError(x.message); }
  }
  return (
    <section className="tools">
      <h2>Ask for a payment</h2>
      <form className="order" onSubmit={look}>
        <div className="row">
          <label>Amount<input value={amount} onChange={(e) => setAmount(e.target.value.replace(",", ".").trim())} inputMode="decimal" maxLength="20" /></label>
          <label>Currency<select value={token} onChange={(e) => setToken(e.target.value)}><option>USDC</option><option>XLM</option></select></label>
        </div>
        <label>Order number<input value={order} onChange={(e) => { setOrder(e.target.value.replace(/[^\w .#:+-]/g, "")); setFound(null); }} placeholder="A-1042" maxLength="64" /></label>
        <Copy label="Link" value={`${location.origin}/app?${query}`} />
        <Code>{`<script src="${location.origin}/button.js" ${attrs.map(([k, v]) => `data-${k}="${v}"`).join(" ")}></script>`}</Code>
        <button className="second" disabled={!order.trim()}>{order.trim() ? `Has order ${order.trim()} been paid?` : "Enter an order number to look it up"}</button>
        {error && <p className="bad" role="alert">{error}</p>}
        {found && <p role="status"><b>{list(found.received) ? `Received ${list(found.received)}.` : "Nothing received yet."}</b> {list(found.waiting) && `${list(found.waiting)} is waiting to be collected.`}</p>}
      </form>
      {found?.payments.length > 0 && <Payments title={`Order ${found.order}`} empty="" data={{ list: found.payments, load() {} }} />}
    </section>
  );
}
