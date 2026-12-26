// Sets up the "steal this shop" page: a practice DNS root, three testnet accounts and a practice contract.
// Writes deployments/demo.json (public) and .demo-keys.json (secret: point DEMO_KEYS at it on the server).
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import * as S from "@stellar/stellar-sdk";
import { fakeDns } from "../demo/dns.mjs";

const settleSeconds = Number(process.env.SETTLE ?? 600);
const dns = fakeDns([], []);
const [customer, owner, thief] = [0, 0, 0].map(() => S.Keypair.random());
for (const k of [customer, owner, thief]) {
  let ok = false;
  for (let i = 0; i < 4 && !ok; i++) ok = await fetch(`https://friendbot.stellar.org/?addr=${k.publicKey()}`).then((r) => r.ok, () => false);
  if (!ok) throw new Error("Friendbot did not answer. Try again.");
}
const contract = execFileSync("stellar", ["contract", "deploy", "--wasm", "target/wasm32v1-none/release/loaf.wasm", "--source", "loaf-deployer", "--network", "testnet", "--", "--roots", JSON.stringify([dns.root]), "--delay", String(settleSeconds)], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
writeFileSync("deployments/demo.json", JSON.stringify({ note: "Practice contract for the steal-this-shop page. Same code as the public one, but it trusts a practice DNS root, so its shops are not real websites.", contract, owner: owner.publicKey(), thief: thief.publicKey(), settleSeconds }, null, 2) + "\n");
writeFileSync(".demo-keys.json", JSON.stringify({ customer: customer.secret(), dns: dns.keys() }), { mode: 0o600 });
console.log("practice contract", contract);
