// Collects a domain's DNSSEC chain over DNS-over-HTTPS and lays it out the way it was signed.
// Nothing here is trusted: the contract re-checks every byte.

const RESOLVERS = ["https://cloudflare-dns.com/dns-query", "https://dns.google/dns-query"];
export const TYPE = { NS: 2, TXT: 16, DS: 43, RRSIG: 46, DNSKEY: 48 };
const SUPPORTED = new Set([8, 13, 15]);

export class DnsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** "Shop.com" -> "shop.com", or throws. */
export function cleanDomain(input) {
  let host = String(input).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[/?#].*$/, "").replace(/\.$/, "");
  try {
    host = new URL(`http://${host}`).hostname; // punycode for international names
  } catch {
    throw new DnsError("bad-domain", "That is not a website name.");
  }
  const ok = host.length <= 230 && host.includes(".") && !/^[\d.]+$/.test(host) &&
    host.split(".").every((l) => /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/.test(l));
  if (!ok) throw new DnsError("bad-domain", "That is not a website name.");
  return host;
}

/**
 * A website, or a person at one: "Shop.com" -> "shop.com", "Alice@Shop.com" -> "alice@shop.com".
 * The person's record sits at alice._loaf.shop.com, and typing that name means the same person.
 */
export function cleanName(input) {
  const text = String(input).trim().toLowerCase();
  const at = /^([^@/]+)@([^@/]+)$/.exec(text);
  const [person, host] = at ? [at[1], cleanDomain(at[2])] : (/^([^.]+)\._loaf\.(.+)$/.exec(text)?.slice(1) ?? [null, null]);
  if (!host && !text.includes("/") && text.includes("@")) throw new DnsError("bad-domain", "Type a website like shop.com, or a person like alice@shop.com.");
  if (!host) return cleanDomain(text);
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(person)) throw new DnsError("bad-domain", "The part before @ can only use letters, numbers and dashes.");
  return `${person}@${cleanDomain(host)}`;
}
export const hostOf = (name) => name.split("@").at(-1);

export function toWire(name) {
  const out = [];
  for (const l of name.split(".").filter(Boolean)) out.push(l.length, ...new TextEncoder().encode(l));
  return Uint8Array.from([...out, 0]);
}

const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) out.set(p, at), (at += p.length);
  return out;
};
const u16 = (n) => Uint8Array.of(n >> 8, n & 255);
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
export const compare = (a, b) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
};

function readName(msg, at) {
  const labels = [];
  let end = null;
  for (let hops = 0; hops < 128; hops++) {
    const len = msg[at];
    if (len === undefined) break;
    if (len >= 0xc0) {
      end ??= at + 2;
      at = ((len & 0x3f) << 8) | msg[at + 1];
    } else if (len === 0) {
      return [labels.join(".").toLowerCase(), end ?? at + 1];
    } else {
      labels.push(new TextDecoder("latin1").decode(msg.subarray(at + 1, at + 1 + len)));
      at += 1 + len;
    }
  }
  throw new DnsError("bad-answer", "The DNS server sent an unreadable answer.");
}

export function parseMessage(msg) {
  const v = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
  let at = 12;
  for (let i = 0; i < v.getUint16(4); i++) at = readName(msg, at)[1] + 4;
  const answers = [];
  for (let i = 0; i < v.getUint16(6); i++) {
    const [name, p] = readName(msg, at);
    const len = v.getUint16(p + 8);
    const type = v.getUint16(p);
    // NS data can point elsewhere in the message, so expand it while the message is at hand.
    answers.push({ name, type, data: type === TYPE.NS ? toWire(readName(msg, p + 10)[0]) : msg.slice(p + 10, p + 10 + len) });
    at = p + 10 + len;
  }
  return { rcode: v.getUint8(3) & 15, answers };
}

async function ask(name, type, fetcher) {
  // Recursion desired, DNSSEC records wanted, no resolver-side filtering.
  const query = concat(Uint8Array.of(0, 0, 1, 0x10, 0, 1, 0, 0, 0, 0, 0, 1), toWire(name), u16(type), u16(1),
    Uint8Array.of(0, 0, 41, 0x10, 0, 0, 0, 0x80, 0, 0, 0));
  let last;
  for (const url of RESOLVERS) {
    try {
      const r = await fetcher(url, {
        method: "POST",
        headers: { "content-type": "application/dns-message", accept: "application/dns-message" },
        body: query,
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const m = parseMessage(new Uint8Array(await r.arrayBuffer()));
      if (m.rcode !== 0 && m.rcode !== 3) throw new Error(`DNS error ${m.rcode}`);
      return m;
    } catch (e) {
      last = e;
    }
  }
  throw new DnsError("unreachable", `DNS lookup failed: ${last?.message}`);
}

function parseSig(d) {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const [signer, end] = readName(d, 18);
  return {
    covers: v.getUint16(0), alg: d[2], ttl: d.slice(4, 8), expiration: v.getUint32(8), inception: v.getUint32(12),
    tag: v.getUint16(16), signer, head: d.slice(0, 18), sig: d.slice(end),
  };
}

export function keyTag(key) {
  let sum = 0;
  key.forEach((b, i) => (sum += i & 1 ? b : b << 8));
  return (sum + (sum >> 16)) & 0xffff;
}

async function lookup(name, type, fetcher) {
  const { answers, rcode } = await ask(name, type, fetcher);
  const own = answers.filter((a) => a.name === name);
  return {
    missing: rcode === 3,
    records: own.filter((a) => a.type === type).map((a) => a.data),
    sigs: own.filter((a) => a.type === TYPE.RRSIG).map((a) => parseSig(a.data)).filter((s) => s.covers === type),
  };
}

/** The exact bytes a zone signs: RRSIG header, signer, then records in canonical order. */
export function signedBytes(name, type, records, sig) {
  const owner = toWire(name);
  const sorted = [...records].sort(compare);
  return concat(sig.head, toWire(sig.signer),
    ...sorted.flatMap((d) => [owner, u16(type), u16(1), sig.ttl, u16(d.length), d]));
}

export const txtValue = (d) => {
  let out = "";
  for (let p = 0; p < d.length; p += 1 + d[p]) out += new TextDecoder().decode(d.subarray(p + 1, p + 1 + d[p]));
  return out;
};

/**
 * Builds the proof for `name`'s TXT records.
 * Throws DnsError: "not-registered", "unsigned" (no DNSSEC), "no-record", "algorithm", "unreachable".
 */
export async function buildProof(name, { fetcher = fetch } = {}) {
  const now = Date.now() / 1000;
  const live = (s) => s.inception <= now && s.expiration > now;
  const labels = name.split(".");
  const names = labels.map((_, i) => labels.slice(i).join(".")).reverse();
  // Every possible zone cut, asked at once.
  const [rootKeys, ...rest] = await Promise.all([
    lookup("", TYPE.DNSKEY, fetcher),
    ...names.map((n) => lookup(n, TYPE.DS, fetcher)),
    ...names.map((n) => lookup(n, TYPE.DNSKEY, fetcher)),
    ...names.map((n) => lookup(n, TYPE.NS, fetcher)),
    lookup(name, TYPE.TXT, fetcher),
  ]);
  const dsAt = new Map(names.map((n, i) => [n, rest[i]]));
  const keysAt = new Map([["", rootKeys], ...names.map((n, i) => [n, rest[names.length + i]])]);
  const nsAt = new Map(names.map((n, i) => [n, rest[2 * names.length + i]]));
  const txt = rest.at(-1);
  const domain = name.replace(/^([^.]+\.)?_loaf\./, "");
  const shown = name === `_loaf.${domain}` || !name.includes("._loaf.") ? domain : `${name.split(".")[0]}@${domain}`;
  if (dsAt.get(domain).missing) throw new DnsError("not-registered", `${domain} does not exist.`);

  const links = [];
  let zone = "";
  let ds = null;
  const step = (target, type, set) => {
    const keys = keysAt.get(zone);
    const byTag = (tag, alg) => keys.records.find((k) => keyTag(k) === tag && k[3] === alg);
    const anchored = (s) => !ds || ds.some((d) => ((d[0] << 8) | d[1]) === s.tag && d[2] === s.alg && d[3] === 2);
    const signer = keys.sigs.filter((s) => live(s) && anchored(s) && byTag(s.tag, s.alg));
    const over = set.sigs.filter((s) => live(s) && s.signer === zone && byTag(s.tag, s.alg));
    const ks = signer.find((s) => SUPPORTED.has(s.alg));
    const ns = over.find((s) => SUPPORTED.has(s.alg));
    if (!ks || !ns) {
      if (signer.length && over.length) throw new DnsError("algorithm", `${zone || "The root"} signs with a method we cannot check yet.`);
      throw new DnsError("unsigned", `${zone || "The root"} has no usable DNSSEC signature.`);
    }
    links.push({
      ksk: byTag(ks.tag, ks.alg), keys: signedBytes(zone, TYPE.DNSKEY, keys.records, ks), keys_sig: ks.sig,
      zsk: byTag(ns.tag, ns.alg), next: signedBytes(target, type, set.records, ns), next_sig: ns.sig,
    });
  };

  for (const n of names) {
    const set = dsAt.get(n);
    if (set.records.length) {
      step(n, TYPE.DS, set);
      zone = n;
      ds = set.records;
    }
  }
  // Its own nameservers but no key published by the parent: the chain stops above this domain.
  const cut = names.some((n) => n.length > zone.length && nsAt.get(n).records.length);
  if (cut || !zone.includes(".")) throw new DnsError("unsigned", `${domain} has not turned on DNSSEC.`);
  if (!txt.records.length) throw new DnsError("no-record", `${shown} has not added a payment record yet.`);
  step(name, TYPE.TXT, txt);
  const last = links.at(-1).next;
  // When the zone signed the record: bytes 12 to 16 of an RRSIG.
  const signedAt = new DataView(last.buffer, last.byteOffset).getUint32(12);
  return { links, zone, signedAt, records: txt.records.map(txtValue) };
}

/** The registered domain's nameservers, used only to pick the right setup guide. */
export async function nameservers(domain, { fetcher = fetch } = {}) {
  const labels = domain.split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    const { answers } = await ask(labels.slice(i).join("."), TYPE.NS, fetcher);
    const found = answers.filter((a) => a.type === TYPE.NS).map((a) => readName(a.data, 0)[0]);
    if (found.length) return found;
  }
  return [];
}

/** Where a name's record lives in DNS. */
export const paymentName = (name) => (name.includes("@") ? name.replace("@", "._loaf.") : `_loaf.${name}`);
/** The bytes the contract knows a name by. */
export const nameWire = (name) => toWire(name.includes("@") ? paymentName(name) : name);

/** Reads the address out of TXT values with the contract's own rules. */
export function readRecord(values) {
  const ours = values.filter((v) => v.startsWith("v=loaf1"));
  if (!ours.length) throw new DnsError("no-record", "This domain has not added a payment record yet.");
  if (ours.length > 1) throw new DnsError("ambiguous-record", "This domain has more than one payment record. It must keep exactly one.");
  const m = /^v=loaf1 addr=([GC][A-Z2-7]{55})$/.exec(ours[0]);
  if (!m) throw new DnsError("bad-record", "This domain's payment record is not written correctly.");
  return m[1];
}
/** The TXT records inside a signed blob, in the order they were signed. */
export function readTxt(signed) {
  const out = [];
  let p = readName(signed, 18)[1];
  while (p < signed.length) {
    const head = readName(signed, p)[1] + 8;
    const end = head + 2 + ((signed[head] << 8) | signed[head + 1]);
    out.push({ at: head, end, text: txtValue(signed.subarray(head + 2, end)) });
    p = end;
  }
  return out;
}

/** Rewrites one record inside a signed blob, as a forger would. The signature no longer matches. */
export function editTxt(signed, index, text) {
  const { at, end } = readTxt(signed)[index];
  const bytes = new TextEncoder().encode(text);
  const parts = [];
  for (let i = 0; i < Math.max(bytes.length, 1); i += 255) {
    const part = bytes.subarray(i, i + 255);
    parts.push(Uint8Array.of(part.length), part);
  }
  const data = concat(...parts);
  return concat(signed.subarray(0, at), u16(data.length), data, signed.subarray(end));
}

export { same, concat };
