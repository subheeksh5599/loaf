// When a domain was registered and when it runs out, from its registry (RDAP). Not every ending publishes this.
const DAY = 86_400_000;

export function createRegistry({ fetcher = fetch } = {}) {
  const cache = new Map();
  let services;

  const get = (url, ms) => fetcher(url, { headers: { accept: "application/rdap+json, application/json" }, signal: AbortSignal.timeout(ms) });
  async function serviceFor(ending) {
    if (!services || services.until < Date.now()) {
      const r = await get("https://data.iana.org/rdap/dns.json", 5000);
      if (!r.ok) throw new Error(`RDAP list ${r.status}`);
      const list = (await r.json()).services.flatMap(([endings, urls]) => endings.map((e) => [e, urls.find((u) => u.startsWith("https:")) ?? null]));
      services = { until: Date.now() + DAY, map: new Map(list) };
    }
    return services.map.get(ending);
  }

  async function ask(domain) {
    const labels = domain.split(".");
    const base = await serviceFor(labels.at(-1));
    if (!base) return null;
    // Shortest first: shop.co.uk is registered, pay.shop.co.uk is not.
    for (let i = labels.length - 2; i >= Math.max(0, labels.length - 3); i--) {
      const r = await get(`${base.replace(/\/?$/, "/")}domain/${labels.slice(i).join(".")}`, 4000);
      if (!r.ok) continue;
      const { events = [] } = await r.json();
      const at = (what) => {
        const t = Date.parse(events.find((e) => e.eventAction === what)?.eventDate ?? "");
        return t ? Math.floor(t / 1000) : null;
      };
      const dates = { registered: at("registration"), expires: at("expiration") };
      if (dates.registered || dates.expires) return dates; // "co.uk" itself has none
    }
    return null;
  }

  /** Never throws and never takes long: these dates only add warnings. */
  return async function lookup(domain) {
    const hit = cache.get(domain);
    if (hit && hit.until > Date.now()) return hit.value;
    const value = ask(domain).then((v) => v, () => { cache.delete(domain); return null; });
    cache.set(domain, { value, until: Date.now() + DAY / 4 });
    if (cache.size > 2000) cache.delete(cache.keys().next().value);
    let t;
    return Promise.race([value, new Promise((r) => (t = setTimeout(r, 3500, null)))]).finally(() => clearTimeout(t));
  };
}
