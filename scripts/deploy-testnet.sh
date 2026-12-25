#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
# Seconds an address must stay published before it can collect. Ten minutes suits a testnet demo; use days for real money.
SETTLE=${SETTLE:-600}
stellar contract build
curl -s https://data.iana.org/root-anchors/root-anchors.xml > /tmp/roots.$$ && for d in \
  E06D44B80B8F1D39A95C0B0D7C65D08458E880409BBC683457104237C7F8EC8D \
  683D2D0ACB8C9B712A1948B27F741219298D0A450D612C483AF444A4C0FB2B16; do
  grep -qi "$d" /tmp/roots.$$ || { echo "IANA does not publish $d"; exit 1; }
done; rm -f /tmp/roots.$$
ledger=$(curl -s https://horizon-testnet.stellar.org/ | node -pe 'JSON.parse(require("fs").readFileSync(0)).core_latest_ledger')
id=$(stellar contract deploy --wasm target/wasm32v1-none/release/loaf.wasm --source loaf-deployer --network testnet \
  -- --roots '["e06d44b80b8f1d39a95c0b0d7c65d08458e880409bbc683457104237c7f8ec8d","683d2d0acb8c9b712a1948b27f741219298d0a450d612c483af444a4c0fb2b16"]' --delay "$SETTLE")
hash=$(shasum -a 256 target/wasm32v1-none/release/loaf.wasm | cut -d' ' -f1)
mkdir -p deployments
printf '{\n  "network": "testnet",\n  "contract": "%s",\n  "wasmSha256": "%s",\n  "ledger": %s,\n  "settleSeconds": %s\n}\n' "$id" "$hash" "$ledger" "$SETTLE" > deployments/testnet.json
cat deployments/testnet.json
