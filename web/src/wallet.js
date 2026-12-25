import { useSyncExternalStore } from "react";

export const PASSPHRASE = "Test SDF Network ; September 2015";
const SECRET = "loaf.test-account";
const LAST = "loaf.account";

let account = null;
try { account = JSON.parse(localStorage.getItem(LAST)); } catch { /* first visit */ }
const listeners = new Set();
function set(next) {
  account = next;
  if (next) localStorage.setItem(LAST, JSON.stringify(next));
  else localStorage.removeItem(LAST);
  listeners.forEach((l) => l());
}
export const useAccount = () => useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => account);

let kit;
async function loadKit() {
  if (!kit) {
    const [{ StellarWalletsKit }, { defaultModules }] = await Promise.all([
      import("@creit.tech/stellar-wallets-kit/sdk"), import("@creit.tech/stellar-wallets-kit/modules/utils"),
    ]);
    StellarWalletsKit.init({ modules: defaultModules(), network: PASSPHRASE });
    kit = StellarWalletsKit;
  }
  return kit;
}

export async function connectWallet() {
  const k = await loadKit();
  const { address } = await k.authModal();
  set({ address, kind: "wallet", id: k.selectedModule.productId });
}

const funded = (address) => fetch(`https://horizon-testnet.stellar.org/accounts/${address}`).then((r) => r.ok, () => false);

/** A throwaway testnet account with free test money. The key stays in this browser. */
export async function useTestAccount() {
  const { Keypair } = await import("@stellar/stellar-sdk");
  let secret = localStorage.getItem(SECRET);
  if (!secret) localStorage.setItem(SECRET, (secret = Keypair.random().secret()));
  const address = Keypair.fromSecret(secret).publicKey();
  // The faucet is slow and sometimes times out after it has already paid, so look before asking again.
  let ok = await funded(address);
  for (let i = 0; i < 3 && !ok; i++) {
    ok = await fetch(`https://friendbot.stellar.org/?addr=${address}`).then((r) => r.ok, () => false) || await funded(address);
  }
  if (!ok) throw new Error("Stellar's free test money is not available right now. Try again in a minute.");
  set({ address, kind: "test" });
}

export function disconnect() {
  if (account?.kind === "wallet") kit?.disconnect().catch(() => {});
  set(null);
}

/** Signs a transaction that has already been checked against what the payer typed. */
export async function sign(tx) {
  if (account.kind === "test") {
    const { Keypair } = await import("@stellar/stellar-sdk");
    tx.sign(Keypair.fromSecret(localStorage.getItem(SECRET)));
    return tx.toXDR();
  }
  try {
    const k = await loadKit();
    k.setWallet(account.id);
    return (await k.signTransaction(tx.toXDR(), { networkPassphrase: PASSPHRASE, address: account.address })).signedTxXdr;
  } catch {
    throw new Error("Your wallet did not sign. Nothing was sent.");
  }
}
