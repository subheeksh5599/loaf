// Runs the deployed contract against today's DNS and sends real testnet payments.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import * as S from "@stellar/stellar-sdk";
import { buildProof, toWire } from "../lib/dns.mjs";

const RPC = "https://soroban-testnet.stellar.org";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const rpc = new S.rpc.Server(RPC);
const { contract } = JSON.parse(readFileSync("deployments/testnet.json"));
const key = S.Keypair.fromSecret(execFileSync("stellar", ["keys", "secret", "signpost-deployer"]).toString().trim());
const bytes = (u) => S.xdr.ScVal.scvBytes(Buffer.from(u));
const addr = (a) => new S.Address(a).toScVal();
const linksVal = (links) => S.xdr.ScVal.scvVec(links.map((l) => S.xdr.ScVal.scvMap(
  Object.keys(l).sort().map((k) => new S.xdr.ScMapEntry({ key: S.xdr.ScVal.scvSymbol(k), val: bytes(l[k]) })))));
const op = (fn, ...a) => new S.Contract(contract).call(fn, ...a);

async function build(o) {
  const acc = await rpc.getAccount(key.publicKey());
  return new S.TransactionBuilder(acc, { fee: "100000", networkPassphrase: S.Networks.TESTNET }).addOperation(o).setTimeout(90).build();
}
async function read(o) {
  const r = await rpc.simulateTransaction(await build(o));
  if (r.error) throw new Error(r.error.split("\n")[0]);
  return { value: S.scValToNative(r.result.retval), instructions: Number(r.transactionData.build().resources().instructions()) };
}
async function send(o) {
  const tx = await rpc.prepareTransaction(await build(o));
  tx.sign(key);
  const sent = await rpc.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error(JSON.stringify(sent.errorResult));
  const r = await rpc.pollTransaction(sent.hash, { attempts: 40 });
  if (r.status !== "SUCCESS") throw new Error(`${r.status} ${sent.hash}`);
  return { hash: sent.hash, value: r.returnValue && S.scValToNative(r.returnValue) };
}

const out = { contract, ranAt: new Date().toISOString(), domains: [], payments: {} };
for (const d of process.argv.slice(2)) {
  try {
    const p = await buildProof(d);
    const good = await read(op("prove", linksVal(p.links)));
    const forged = structuredClone(p.links);
    forged.at(-1).next[forged.at(-1).next.length - 2] ^= 1;
    let refused = false;
    try { await read(op("prove", linksVal(forged))); } catch { refused = true; }
    out.domains.push({ domain: d, verified: good.value.records.length, instructions: good.instructions, forgeryRefused: refused });
  } catch (e) {
    out.domains.push({ domain: d, refused: e.code ?? e.message });
  }
  console.log(JSON.stringify(out.domains.at(-1)));
}
const deadline = (await rpc.getLatestLedger()).closeTime;
const soon = BigInt(Number(deadline ?? Math.floor(Date.now() / 1000)) + 330);
const held = await send(op("hold", addr(key.publicKey()), bytes(toWire("dorahacks.io")), addr(XLM), S.nativeToScVal(50_000_000n, { type: "i128" }), S.nativeToScVal(soon, { type: "u64" })));
out.payments.hold = held.hash;
console.log("held 5 XLM, number", held.value, held.hash);
const refund = op("refund", addr(key.publicKey()), S.nativeToScVal(held.value, { type: "u32" }));
try { await read(refund); console.log("EARLY REFUND WORKED: BUG"); } catch (e) { console.log("early refund refused:", e.message.slice(0, 60)); }
while (Date.now() / 1000 < Number(soon) + 12) await new Promise((r) => setTimeout(r, 5000));
out.payments.refund = (await send(refund)).hash;
console.log("refunded", out.payments.refund);
writeFileSync("deployments/testnet-run.json", JSON.stringify(out, null, 2) + "\n");
