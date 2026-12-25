// Contract calls, amounts and plain-language errors. Shared by the server, the scripts and the browser.
import { Buffer } from "buffer";
import * as S from "@stellar/stellar-sdk";
import { toWire } from "./dns.mjs";

export const NETWORKS = {
  testnet: {
    passphrase: S.Networks.TESTNET,
    rpc: "https://soroban-testnet.stellar.org",
    explorer: "https://stellar.expert/explorer/testnet",
    tokens: {
      XLM: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
      USDC: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    },
  },
};

const { xdr } = S;
const bytes = (u) => xdr.ScVal.scvBytes(Buffer.from(u));
const addr = (a) => new S.Address(a).toScVal();
const int = (v, type) => S.nativeToScVal(v, { type });
const linksVal = (links) =>
  xdr.ScVal.scvVec(links.map((l) => xdr.ScVal.scvMap(
    Object.keys(l).sort().map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: bytes(l[k]) })))));

/** Operations for one deployed contract. */
export const calls = (contract) => {
  const c = new S.Contract(contract);
  return {
    prove: (links) => c.call("prove", linksVal(links)),
    pay: (from, domain, token, amount, links) =>
      c.call("pay", addr(from), bytes(toWire(domain)), addr(token), int(amount, "i128"), linksVal(links)),
    hold: (from, domain, token, amount, deadline) =>
      c.call("hold", addr(from), bytes(toWire(domain)), addr(token), int(amount, "i128"), int(deadline, "u64")),
    claim: (from, number, links) => c.call("claim", addr(from), int(number, "u32"), linksVal(links)),
    refund: (from, number) => c.call("refund", addr(from), int(number, "u32")),
    waiting: (from, number) => c.call("waiting", addr(from), int(number, "u32")),
  };
};

export function fromWire(wire) {
  const out = [];
  for (let p = 0; wire[p]; p += 1 + wire[p]) out.push(new TextDecoder().decode(Uint8Array.from(wire.subarray(p + 1, p + 1 + wire[p]))));
  return out.join(".");
}

const MAX = 2n ** 63n - 1n;
/** "1.25" -> 12500000n. Strings only: floats cannot carry money. */
export function parseAmount(text) {
  if (typeof text !== "string" || !/^\d{1,12}(\.\d{1,7})?$/.test(text)) return null;
  const [whole, part = ""] = text.split(".");
  const n = BigInt(whole) * 10_000_000n + BigInt(part.padEnd(7, "0"));
  return n > 0n && n <= MAX ? n : null;
}
export function formatAmount(n) {
  const s = BigInt(n).toString().padStart(8, "0");
  return `${s.slice(0, -7)}.${s.slice(-7)}`.replace(/\.?0+$/, "");
}

const CONTRACT_ERRORS = {
  1: ["bad-proof", "The domain's DNS answer could not be read."],
  2: ["bad-proof", "The domain's DNS keys do not match what its registry published."],
  3: ["bad-proof", "The domain is using a DNS key that cannot be trusted."],
  4: ["bad-proof", "The domain's DNS signature is wrong."],
  5: ["algorithm", "The domain signs its DNS with a method Loaf cannot check yet."],
  6: ["expired", "The domain's DNS signature has run out. Try again in a minute."],
  7: ["expired", "The domain's DNS signature is not valid yet. Try again in a minute."],
  8: ["bad-proof", "The DNS answer was signed by the wrong domain."],
  9: ["wildcard", "The payment record must be added for this exact name, not as a wildcard."],
  10: ["bad-proof", "The proof is for a different domain."],
  11: ["no-record", "This domain has not added a payment record yet."],
  12: ["ambiguous-record", "This domain has more than one payment record. It must keep exactly one."],
  13: ["bad-record", "This domain's payment record is not written correctly."],
  14: ["stale-record", "This domain changed its address recently and the old record is still being served. Try again in a few minutes."],
  15: ["bad-amount", "The amount must be more than zero."],
  16: ["bad-deadline", "The wait must be between 5 minutes and 90 days."],
  17: ["not-found", "That payment was already claimed or refunded, or never existed."],
  18: ["deadline-passed", "The deadline has passed, so this money can only go back to the sender."],
  19: ["too-early", "This money can still be claimed. It can be refunded after the deadline."],
};

// The built-in Stellar token's own error numbers.
const TOKEN_ERRORS = {
  6: ["no-account", "One of the accounts does not exist on Stellar yet."],
  10: ["low-balance", "There is not enough money in the sending account."],
  11: ["not-allowed", "This account is not allowed to hold this currency."],
  13: ["no-trustline", "One of the accounts has not added this currency yet."],
};

/** Turns a chain failure into { code, message }. `e.origin` is the contract that raised it. */
export function explain(e, contract) {
  const text = String(e?.message ?? e);
  const found = e?.origin ? (e.origin === contract ? CONTRACT_ERRORS : TOKEN_ERRORS)[e.number] : null;
  if (found) return { code: found[0], message: found[1] };
  if (/Error\(Crypto/i.test(text)) return { code: "bad-proof", message: "The domain's DNS signature is wrong." };
  if (/Account not found/i.test(text)) return { code: "no-account", message: "The sending account does not exist on Stellar yet." };
  return { code: "failed", message: "Stellar refused this payment." };
}

/** Decodes a transaction that calls the contract, or returns null if it does anything else. */
export function readCall(envelope, passphrase, contract) {
  let tx;
  try { tx = S.TransactionBuilder.fromXDR(envelope, passphrase); } catch { return null; }
  if (!(tx instanceof S.Transaction) || tx.operations.length !== 1) return null;
  const op = tx.operations[0];
  if (op.type !== "invokeHostFunction" || op.source || op.func.switch().name !== "hostFunctionTypeInvokeContract") return null;
  const call = op.func.invokeContract();
  if (S.Address.fromScAddress(call.contractAddress()).toString() !== contract) return null;
  return { tx, source: tx.source, fn: call.functionName().toString(), args: call.args().map((a) => S.scValToNative(a)) };
}

/**
 * Run in the browser before signing. Throws unless the transaction does exactly what the payer typed,
 * so a dishonest server cannot get a different payment signed.
 */
export function assertPayment(envelope, { passphrase, contract, mode, from, domain, token, amount }) {
  const call = readCall(envelope, passphrase, contract);
  const good = call && call.source === from && call.fn === mode && call.args[0] === from &&
    fromWire(call.args[1]) === domain && call.args[2] === token && call.args[3] === parseAmount(amount) &&
    BigInt(call.tx.fee) <= 100_000_000n;
  if (!good) throw new Error("The prepared payment does not match what you entered. Nothing was signed.");
  return call.tx;
}
