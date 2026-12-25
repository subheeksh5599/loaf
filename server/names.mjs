import { readFileSync } from "node:fs";
import { domainToUnicode } from "node:url";

const PAIRS = [[/rn/g, "m"], [/vv/g, "w"], [/cl/g, "d"]];
const LOOKS = { 0: "o", 1: "l", i: "l", 3: "e", 5: "s", 8: "b", "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x", "і": "l", "ѕ": "s", "ԁ": "d", "ο": "o", "α": "a", "ı": "l" };

/** What a name looks like at a glance: circ1e.com and circle.com give the same result. */
export function skeleton(name) {
  let s = domainToUnicode(name).normalize("NFKD").replace(/\p{M}/gu, "");
  s = [...s].map((c) => LOOKS[c] ?? c).join("");
  for (const [re, to] of PAIRS) s = s.replace(re, to);
  return s;
}

/** Every way to drop one letter. Two names sharing one differ by a single typo or swap. */
const drops = (s) => [...s].map((_, i) => s.slice(0, i) + s.slice(i + 1));

function oneTypo(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (a[i] === b[i]) i++;
  const [x, y] = [a.slice(i), b.slice(i)];
  return x.slice(1) === y || x === y.slice(1) || x.slice(1) === y.slice(1) || (x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2));
}

/** `list` is ordered by popularity. Finds the well-known site a name could be mistaken for. */
export function createNames(list = readFileSync(new URL("./data/names.txt", import.meta.url), "utf8").trim().split("\n")) {
  const known = new Set(list);
  const looks = new Map();
  const typos = new Map();
  const first = new Map();
  const put = (m, k, v) => m.has(k) || m.set(k, v);
  list.forEach((name, rank) => {
    const dot = name.indexOf(".");
    const [label, rest] = [name.slice(0, dot), name.slice(dot)];
    put(looks, skeleton(name), name);
    if (label.length >= 5) for (const d of [label, ...drops(label)]) {
      const k = d + rest;
      typos.has(k) ? typos.get(k).push(name) : typos.set(k, [name]);
    }
    if (label.length >= 5 && rank < 3000) put(first, label, name);
  });

  return function similar(domain) {
    if (known.has(domain)) return null;
    const labels = domain.split(".");
    // circle.com.pay-now.io belongs to pay-now.io.
    for (let i = 2; i < labels.length; i++) if (known.has(labels.slice(0, i).join("."))) return labels.slice(0, i).join(".");
    // A subdomain of a well-known site is that site's own business.
    for (let i = 1; i < labels.length - 1; i++) if (known.has(labels.slice(i).join("."))) return null;
    const alike = looks.get(skeleton(domain));
    if (alike) return alike;
    const [label, rest] = [labels[0], `.${labels.slice(1).join(".")}`];
    if (label.length >= 4) for (const d of [label, ...drops(label)]) {
      const hit = typos.get(d + rest)?.find((n) => oneTypo(label, n.slice(0, n.indexOf("."))));
      if (hit) return hit;
    }
    return first.get(label) ?? null;
  };
}
