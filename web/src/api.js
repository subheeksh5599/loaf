export async function api(path, body) {
  let r;
  try {
    r = await fetch(`/api${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  } catch {
    throw Object.assign(new Error("You seem to be offline. Try again."), { code: "offline" });
  }
  const data = await r.json().catch(() => null);
  if (!data) throw Object.assign(new Error("Loaf's server did not answer. Try again."), { code: "server" });
  if (data.error) throw Object.assign(new Error(data.error.message), { code: data.error.code, domain: data.domain });
  return data;
}

export const txUrl = (hash) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
export const short = (a) => (a ? `${a.slice(0, 5)}…${a.slice(-5)}` : "");
export const when = (seconds) => new Date(seconds * 1000).toLocaleString(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
export const isAddress = (a) => /^[GC][A-Z2-7]{55}$/.test(a);
