import { readFileSync } from "node:fs";
import { calls, NETWORKS } from "../lib/loaf.mjs";
import { fakeDns } from "../demo/dns.mjs";
import { createDemo } from "../demo/shops.mjs";
import { createApp } from "./app.mjs";
import { createChain } from "./chain.mjs";
import { createKeeper } from "./keeper.mjs";
import { createNames } from "./names.mjs";
import { createRegistry } from "./registry.mjs";
import { createStore } from "./store.mjs";

const { RELAYER_SECRET, DB_PATH = "loaf.db", PORT = "8787", HOST = "127.0.0.1", ALLOWED_ORIGINS = "", PROXY_KEY = "", RPC_URL, DEMO_KEYS } = process.env;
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
const keeper = createKeeper({ chain, store, ops, contract, startLedger: deployment.ledger, delay: deployment.settleSeconds });

// The "steal this shop" page: its own practice contract, DNS root and accounts.
let demo = null;
if (DEMO_KEYS) {
  const keys = JSON.parse(readFileSync(DEMO_KEYS));
  const site = JSON.parse(readFileSync(new URL("../deployments/demo.json", import.meta.url)));
  demo = createDemo({
    chain: createChain({ rpc: network.rpc, passphrase: network.passphrase, relayer: keys.customer }), dns: fakeDns([], [], keys.dns),
    contract: site.contract, owner: site.owner, thief: site.thief, delay: site.settleSeconds, token: network.tokens.XLM, explorer: network.explorer, store,
  });
  if (`${store.meta("demo-contract")}` !== site.contract) {
    demo.shops.clear();
    store.setMeta("demo-shops", "[]");
    store.setMeta("demo-contract", site.contract);
  }
  demo.start();
}
const app = createApp({ demo, chain, store, keeper, ops, network, contract, origins: ALLOWED_ORIGINS.split(",").filter(Boolean), proxyKey: PROXY_KEY, delay: deployment.settleSeconds, similar: createNames(), registry: createRegistry() });

keeper.start();
app.listen(Number(PORT), HOST, () => console.log(`Loaf API on http://${HOST}:${PORT} (${network.name}, ${contract})`));
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => {
  keeper.stop();
  demo?.stop();
  app.close(() => { store.close(); process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
});
