// TEST ONLY. The real API on a private test DNS with its own test contract, for clicking through the website.
// Prints the contract address to build the website with (VITE_CONTRACT). Needs the built contract and a funded loaf-deployer key.
import { execFileSync } from "node:child_process";
import * as S from "@stellar/stellar-sdk";
import { calls, NETWORKS } from "../lib/loaf.mjs";
import { createApp } from "../server/app.mjs";
import { createChain } from "../server/chain.mjs";
import { createKeeper } from "../server/keeper.mjs";
import { createStore } from "../server/store.mjs";
import { fakeDns } from "../demo/dns.mjs";
import { createDemo } from "../demo/shops.mjs";

const delay = 40;
const network = { name: "testnet", ...NETWORKS.testnet };
const dns = fakeDns(["shop.test", "bakery.test"]);
const [shop, relayer, customer] = [0, 0, 0].map(() => S.Keypair.random());
for (const k of [shop, relayer, customer]) await fetch(`https://friendbot.stellar.org/?addr=${k.publicKey()}`);
dns.set("shop.test", [`v=loaf1 addr=${shop.publicKey()}`]);
dns.set("alice@shop.test", [`v=loaf1 addr=${relayer.publicKey()}`]);

const chain = createChain({ rpc: network.rpc, passphrase: network.passphrase, relayer: relayer.secret() });
const startLedger = await chain.latest();
const contract = execFileSync("stellar", ["contract", "deploy", "--wasm", "target/wasm32v1-none/release/loaf.wasm", "--source", "loaf-deployer", "--network", "testnet", "--", "--roots", JSON.stringify([dns.root]), "--delay", String(delay)], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
const ops = calls(contract);
const store = createStore(":memory:");
const keeper = createKeeper({ chain, store, ops, contract, startLedger, fetcher: dns.fetcher, checkEvery: Number(process.env.CHECK_EVERY ?? 10), delay });
const demo = createDemo({ chain: createChain({ rpc: network.rpc, passphrase: network.passphrase, relayer: customer.secret() }), contract, dns, owner: shop.publicKey(), thief: relayer.publicKey(), token: network.tokens.XLM, explorer: network.explorer, store, delay, size: 2 });
demo.start();
const app = createApp({ chain, store, keeper, ops, network, contract, fetcher: dns.fetcher, delay, demo, limits: { lookup: 1000, relay: 1000 } });
keeper.start();
// "POST /_join" stands in for bakery.test's owner adding the record, "POST /_move" for shop.test being taken over.
const [api] = app.listeners("request");
app.removeAllListeners("request");
app.on("request", (req, res) => {
  if (!["/_join", "/_move"].includes(req.url)) return api(req, res);
  if (req.url === "/_move") dns.set("shop.test", [`v=loaf1 addr=${relayer.publicKey()}`]);
  else dns.set("bakery.test", [`v=loaf1 addr=${shop.publicKey()}`]);
  res.end("{}");
});
app.listen(8787, "127.0.0.1", () => console.log(`contract ${contract}\nshop ${shop.publicKey()}`));
