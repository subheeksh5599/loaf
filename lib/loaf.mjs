// Contract calls, amounts and plain-language errors. Shared by the server, the scripts and the browser.
import { Buffer } from "buffer";
import * as S from "@stellar/stellar-sdk";
import { nameWire } from "./dns.mjs";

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
const text = (t) => bytes(new TextEncoder().encode(t));
export const readText = (b) => new TextDecoder().decode(Uint8Array.from(b ?? []));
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
    pay: (from, domain, token, amount, to, links, order = "") =>
      c.call("pay", addr(from), bytes(nameWire(domain)), addr(token), int(amount, "i128"), addr(to), text(order), linksVal(links)),
    announce: (domain, links) => c.call("announce", bytes(nameWire(domain)), linksVal(links)),
    extend: () => c.call("extend"),
    record: (domain) => c.call("record", bytes(nameWire(domain))),
    cancel: (from, number) => c.call("cancel", addr(from), int(number, "u32")),
    hold: (from, domain, token, amount, deadline, order = "") =>
      c.call("hold", addr(from), bytes(nameWire(domain)), addr(token), int(amount, "i128"), int(deadline, "u64"), text(order)),
    resolve: (domain) => c.call("resolve", bytes(nameWire(domain))),
    claim: (from, number, links) => c.call("claim", addr(from), int(number, "u32"), linksVal(links)),
    refund: (from, number) => c.call("refund", addr(from), int(number, "u32")),
    waiting: (from, number) => c.call("waiting", addr(from), int(number, "u32")),
  };
};

export function fromWire(wire) {
  const out = [];
  for (let p = 0; wire[p]; p += 1 + wire[p]) out.push(new TextDecoder().decode(Uint8Array.from(wire.subarray(p + 1, p + 1 + wire[p]))));
  return out[1] === "_loaf" && out.length > 2 ? `${out[0]}@${out.slice(2).join(".")}` : out.join(".");
}

/** An order number: up to 64 plain characters, or empty. Returns null if it cannot be used. */
export const cleanOrder = (v) => (v == null || v === "" ? "" : typeof v === "string" && /^[\w .#:+-]{1,64}$/.test(v.trim()) ? v.trim() : null);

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
  16: ["bad-deadline", "The wait is too short or longer than 30 days."],
  17: ["not-found", "That payment was already claimed or refunded, or never existed."],
  18: ["deadline-passed", "The deadline has passed, so this money can only go back to the sender."],
  19: ["too-early", "This money can still be claimed. It can be refunded after the deadline."],
  20: ["changed", "This website changed its payment address recently, so paying it directly is paused."],
  21: ["not-settled", "The address was added too recently to collect waiting money."],
  22: ["wrong-address", "This website's address changed while you were paying. Nothing was sent."],
  23: ["bad-order", "The order number can have up to 64 characters."],
};

// The built-in Stellar token's own error numbers.
const TOKEN_ERRORS = {
  6: ["no-account", "One of the accounts does not exist on Stellar yet."],
  10: ["low-balance", "There is not enough money in the sending account."],
  11: ["not-allowed", "This account is not allowed to hold this currency."],
  13: ["no-trustline", "One of the accounts has not added this currency yet."],
};

const TOKENS = new Set(Object.values(NETWORKS).flatMap((n) => Object.values(n.tokens)));

/** Turns a chain failure into { code, message }. `e.origin` is the contract that raised it. */
export function explain(e, contract) {
  const text = String(e?.message ?? e);
  const table = e?.origin === contract ? CONTRACT_ERRORS : TOKENS.has(e?.origin) ? TOKEN_ERRORS : null;
  const found = table?.[e.number];
  if (found) return { code: found[0], message: found[1] };
  // Raised while Stellar asks a smart wallet whether it approved the payment.
  if (/Error\(Auth/i.test(text)) return { code: "bad-signature", message: "The sending wallet did not approve this payment." };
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
export function assertPayment(envelope, { passphrase, contract, mode, from, domain, token, amount, to, order = "" }) {
  const call = readCall(envelope, passphrase, contract);
  const good = call && call.source === from && call.fn === mode && call.args[0] === from &&
    fromWire(call.args[1]) === domain && call.args[2] === token && call.args[3] === parseAmount(amount) &&
    (mode !== "pay" || call.args[4] === to) && readText(call.args[5]) === order &&
    BigInt(call.tx.fee) <= 100_000_000n;
  if (!good) throw new Error("The prepared payment does not match what you entered. Nothing was signed.");
  return call.tx;
}

/** assertPayment for taking waiting money back. */
export function assertCancel(envelope, { passphrase, contract, from, number }) {
  const call = readCall(envelope, passphrase, contract);
  const good = call && call.source === from && call.fn === "cancel" && call.args[0] === from && call.args[1] === number && BigInt(call.tx.fee) <= 100_000_000n;
  if (!good) throw new Error("The prepared request does not match what you asked for. Nothing was signed.");
  return call.tx;
}

/**
 * Decodes a smart wallet's approval, or returns null unless it approves exactly one Loaf payment
 * and the one token transfer that payment makes, or taking one waiting payment back.
 */
export function readApproval(encoded, contract) {
  try {
    const entry = xdr.SorobanAuthorizationEntry.fromXDR(encoded, "base64");
    const info = S.inspectAuthEntry(entry);
    // "sourceAccount" would borrow the approval of whoever pays the fee.
    if (info.credentialType !== "address" || !S.StrKey.isValidContract(info.address)) return null;
    const from = info.address;
    const read = (inv) => {
      const f = inv.function().contractFn();
      return { to: S.Address.fromScAddress(f.contractAddress()).toString(), fn: f.functionName().toString(), args: f.args().map((a) => S.scValToNative(a)) };
    };
    const subs = info.invocation.subInvocations();
    const common = {
      entry, from, signed: entry.credentials().address().signature().switch().name !== "scvVoid",
      id: `${from}:${info.nonce}`, expires: info.signatureExpirationLedger,
    };
    const top = read(info.invocation);
    if (top.to === contract && top.fn === "cancel" && !subs.length && top.args.length === 2 && top.args[0] === from) return { ...common, mode: "cancel", number: top.args[1] };
    if (subs.length !== 1 || subs[0].subInvocations().length) return null;
    const root = top;
    const move = read(subs[0]);
    let args = root.args;
    if (root.to !== contract || move.fn !== "transfer") return null;
    if (root.fn === "hold") {
      if (args.length !== 6 || args[0] !== from || move.args[1] !== contract) return null;
      args = args.slice(1);
    } else if (root.fn !== "pay" || args.length !== 5 || args[3] !== move.args[1]) return null;
    const [wire, token, amount, last, order] = args;
    if (move.to !== token || move.args[0] !== from || move.args[2] !== amount) return null;
    return { ...common, mode: root.fn, domain: fromWire(wire), token, amount, deadline: root.fn === "hold" ? last : null, to: move.args[1], order: readText(order) };
  } catch {
    return null;
  }
}

/** The 32 bytes a smart wallet signs, for example as the passkey challenge. */
export function approvalPayload(encoded, passphrase) {
  const entry = xdr.SorobanAuthorizationEntry.fromXDR(encoded, "base64");
  const until = entry.credentials().address().signatureExpirationLedger();
  return S.hash(S.buildAuthorizationEntryPreimage(entry, until, passphrase).toXDR());
}

/** Puts the wallet's signature value into the approval. */
export function signApproval(encoded, signature) {
  const entry = xdr.SorobanAuthorizationEntry.fromXDR(encoded, "base64");
  entry.credentials().address().signature(signature);
  return entry.toXDR("base64");
}

/** assertPayment for smart wallets. `to` is the address shown to the payer; leave it out for a hold. */
export function assertApproval(encoded, { contract, mode, from, domain, token, amount, to = contract, order = "" }) {
  const a = readApproval(encoded, contract);
  const good = a && a.mode === mode && a.from === from && a.domain === domain && a.token === token &&
    a.amount === parseAmount(amount) && a.to === to && a.order === order;
  if (!good) throw new Error("The prepared payment does not match what you entered. Nothing was signed.");
  return a;
}
