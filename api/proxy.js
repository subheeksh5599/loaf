// Passes /api/* to the Loaf server, so the browser only ever talks to this site.
export const config = { api: { bodyParser: false }, maxDuration: 60 };

export default async function handler(req, res) {
  const { BACKEND_URL, PROXY_KEY = "" } = process.env;
  const url = new URL(req.url, "http://x");
  const path = url.searchParams.get("path") ?? "";
  if (!BACKEND_URL) return res.status(500).json({ error: { code: "server", message: "BACKEND_URL is not set." } });
  if (!["GET", "POST"].includes(req.method) || path.includes("..")) return res.status(405).json({ error: { code: "wrong-method", message: "Wrong method." } });
  const parts = [];
  let size = 0;
  for await (const c of req) {
    if ((size += c.length) > 64_000) return res.status(413).json({ error: { code: "too-large", message: "The request is too large." } });
    parts.push(c);
  }
  try {
    const r = await fetch(`${BACKEND_URL}/${path.split("/").map(encodeURIComponent).join("/")}`, {
      method: req.method,
      headers: { "x-loaf-key": PROXY_KEY, "x-loaf-client": String(req.headers["x-real-ip"] ?? "site"), "content-type": "application/json" },
      body: req.method === "POST" ? Buffer.concat(parts) : undefined,
      signal: AbortSignal.timeout(55_000),
    });
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.status(r.status).send(await r.text());
  } catch {
    res.status(502).json({ error: { code: "server", message: "Loaf's server did not answer. Try again." } });
  }
}
