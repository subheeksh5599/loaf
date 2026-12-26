// Pay button: <script src=".../button.js" data-to="shop.com" data-amount="5" data-token="USDC" data-order="A-1042"></script>
(() => {
  const me = document.currentScript;
  const { to, amount, token, order, label } = me.dataset;
  if (!to) return console.error("Loaf button: data-to is missing.");
  const q = new URLSearchParams({ to, ...(amount && { amount }), ...(token && { token }), ...(order && { order }) });
  const a = document.createElement("a");
  a.href = `${new URL(me.src).origin}/app?${q}`;
  a.textContent = label || (amount ? `Pay ${amount} ${token || "XLM"} with Loaf` : "Pay with Loaf");
  a.target = "_blank";
  a.rel = "noopener";
  a.style.cssText = "display:inline-block;padding:13px 22px;border-radius:10px;border:2px solid #22170f;background:#ffd95a;color:#22170f;font:600 17px/1.2 system-ui,sans-serif;text-decoration:none";
  me.replaceWith(a);
})();
