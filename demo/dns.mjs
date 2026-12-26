// A PRACTICE DNS with its own root key, for tests and the "steal this shop" page. A contract that trusts this root is a practice contract:
// the public deployment trusts only the ICANN root.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { concat, keyTag, paymentName, signedBytes, toWire, TYPE } from "../lib/dns.mjs";

const u16 = (n) => Uint8Array.of(n >> 8, n & 255);
const u32 = (n) => Uint8Array.of(n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255);
const b64 = (s) => new Uint8Array(Buffer.from(s, "base64url"));

function makeKey(alg, flags, pem) {
  const pair = pem ? { privateKey: createPrivateKey(pem), publicKey: createPublicKey(pem) } : alg === 8 ? generateKeyPairSync("rsa", { modulusLength: 2048 })
    : alg === 13 ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("ed25519");
  const jwk = pair.publicKey.export({ format: "jwk" });
  const pub = alg === 8 ? concat(Uint8Array.of(3, 1, 0, 1), b64(jwk.n)) : alg === 13 ? concat(b64(jwk.x), b64(jwk.y)) : b64(jwk.x);
  return {
    pem: pair.privateKey.export({ type: "pkcs8", format: "pem" }),
    alg, rdata: concat(u16(flags), Uint8Array.of(3, alg), pub),
    sign: (m) => new Uint8Array(alg === 15 ? sign(null, m, pair.privateKey) : sign("sha256", m, { key: pair.privateKey, ...(alg === 13 && { dsaEncoding: "ieee-p1363" }) })),
  };
}

export function fakeDns(extra = [], unsigned = ["plain.test", "shop.co.test"], saved = {}) {
  const zones = { "": 8, test: 13, "co.test": 13, "ed.test": 15, ...Object.fromEntries(extra.map((z) => [z, 13])) };
  const keys = Object.fromEntries(Object.entries(zones).map(([z, alg]) => [z, { ksk: makeKey(alg, 257, saved[z]?.[0]), zsk: makeKey(alg, 256, saved[z]?.[1]) }]));
  const digest = (z) => createHash("sha256").update(toWire(z)).update(keys[z].ksk.rdata).digest();
  const txt = new Map();
  const state = { down: false, queries: 0 };
  const zoneOf = (name, strict) => Object.keys(zones).filter((z) => (z === "" || name === z || name.endsWith(`.${z}`)) && !(strict && name === z)).sort((a, b) => b.length - a.length)[0];

  function answer(name, type) {
    let records, zone = zoneOf(name, type === TYPE.DS), at = Math.floor(Date.now() / 1000) - 5;
    if (type === TYPE.NS && name && (keys[name] || unsigned.includes(name))) return [{ type, data: toWire("ns1.example") }];
    if (type === TYPE.DNSKEY && keys[name]) records = [keys[name].ksk.rdata, keys[name].zsk.rdata];
    else if (type === TYPE.DS && name && keys[name]) records = [concat(u16(keyTag(keys[name].ksk.rdata)), Uint8Array.of(zones[name], 2), digest(name))];
    else if (type === TYPE.TXT && txt.has(name)) {
      const t = txt.get(name);
      at = t.signedAt ?? at;
      records = t.values.map((v) => concat(Uint8Array.of(v.length), new TextEncoder().encode(v)));
    } else return [];
    const out = records.map((data) => ({ type, data }));
    if (unsigned.some((u) => name === u || name.endsWith(`.${u}`))) return out;
    const key = type === TYPE.DNSKEY ? keys[zone].ksk : keys[zone].zsk;
    const head = concat(u16(type), Uint8Array.of(key.alg, name.split(".").filter(Boolean).length), u32(300), u32(at + 86_400), u32(at), u16(keyTag(key.rdata)));
    const sig = key.sign(signedBytes(name, type, records, { head, signer: zone, ttl: u32(300) }));
    return [...out, { type: TYPE.RRSIG, data: concat(head, toWire(zone), sig) }];
  }

  async function fetcher(_, { body }) {
    if (state.down) throw new Error("offline");
    state.queries++;
    const labels = [];
    let p = 12;
    for (; body[p]; p += 1 + body[p]) labels.push(new TextDecoder().decode(body.subarray(p + 1, p + 1 + body[p])));
    const name = labels.join(".");
    const rrs = answer(name, (body[p + 1] << 8) | body[p + 2]);
    const known = [...Object.keys(zones), ...unsigned, ...txt.keys()].some((k) => k === name || k.endsWith(`.${name}`));
    const msg = concat(Uint8Array.of(0, 0, 0x81, known ? 0x80 : 0x83, 0, 1), u16(rrs.length), u32(0), body.subarray(12, p + 5),
      ...rrs.flatMap((r) => [toWire(name), u16(r.type), u16(1), u32(300), u16(r.data.length), r.data]));
    return new Response(msg);
  }

  return {
    fetcher, state, root: digest("").toString("hex"),
    keys: () => Object.fromEntries(Object.entries(keys).map(([z, k]) => [z, [k.ksk.pem, k.zsk.pem]])),
    set: (name, values, signedAt) => txt.set(paymentName(name), { values, signedAt }),
    clear: (name) => txt.delete(paymentName(name)),
  };
}
