import { readFileSync } from "node:fs";
import { calls, NETWORKS } from "../lib/loaf.mjs";
import { createApp } from "./app.mjs";
import { createChain } from "./chain.mjs";
import { createKeeper } from "./keeper.mjs";
import { createNames } from "./names.mjs";
import { createRegistry } from "./registry.mjs";
import { createStore } from "./store.mjs";

const { RELAYER_SECRET, DB_PATH = "loaf.db", PORT = "8787", HOST = "127.0.0.1", ALLOWED_ORIGINS = "", PROXY_KEY = "", RPC_URL } = process.env;
if (!RELAYER_SECRET) {
  console.error("RELAYER_SECRET is not set");
  process.exit(1);
}
const deployment = JSON.parse(readFileSync(new URL("../deployments/testnet.json", import.meta.url)));
const network = { name: deployment.network, ...NETWORKS[deployment.network], ...(RPC_URL && { rpc: RPC_URL }) };
const { contract } = deployment;

const chain = createChain({ rpc: network.rpc, passphrase: network.passphrase, relayer: RELAYER_SECRET });
const store = createStore(DB_PATH);
if ((store.meta("contract") ?? contract) !== contract) {
  console.error(`${DB_PATH} belongs to another contract. Point DB_PATH at a new file.`);
  process.exit(1);
}
store.setMeta("contract", contract);
const ops = calls(contract);
const keeper = createKeeper({ chain, store, ops, contract, startLedger: deployment.ledger });
const app = createApp({ chain, store, keeper, ops, network, contract, origins: ALLOWED_ORIGINS.split(",").filter(Boolean), proxyKey: PROXY_KEY, delay: deployment.settleSeconds, similar: createNames(), registry: createRegistry() });

keeper.start();
app.listen(Number(PORT), HOST, () => console.log(`Loaf API on http://${HOST}:${PORT} (${network.name}, ${contract})`));
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => {
  keeper.stop();
  app.close(() => { store.close(); process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
});
