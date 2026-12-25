import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanDomain, compare, keyTag, toWire, parseMessage, buildProof, DnsError } from "./dns.mjs";

test("names are cleaned or refused", () => {
  assert.equal(cleanDomain(" https://Shop.com/pay?x=1 "), "shop.com");
  assert.equal(cleanDomain("bücher.example"), "xn--bcher-kva.example");
  for (const bad of ["", "shop", "1.2.3.4", "a b.com", "-a.com", "shop..com"]) assert.throws(() => cleanDomain(bad), DnsError);
});

test("canonical order compares bytes, then length", () => {
  const sorted = [[2], [1, 5], [1]].map((x) => Uint8Array.from(x)).sort(compare).map((x) => [...x]);
  assert.deepEqual(sorted, [[1], [1, 5], [2]]);
});

test("a compression loop does not hang", () => {
  const msg = Uint8Array.from([0, 0, 0x81, 0x80, 0, 1, 0, 0, 0, 0, 0, 0, 0xc0, 12]);
  assert.throws(() => parseMessage(msg), DnsError);
});

test("an unreachable resolver is reported, never treated as unsigned", async () => {
  const fetcher = async () => { throw new Error("offline"); };
  await assert.rejects(buildProof("_signpost.shop.com", { fetcher }), { code: "unreachable" });
});

test("wire form and key tags", () => {
  assert.deepEqual([...toWire("a.bc")], [1, 97, 2, 98, 99, 0]);
  assert.equal(keyTag(Uint8Array.of(1, 1, 3, 13)), 0x0101 + 0x030d);
});
