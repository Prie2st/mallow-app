#!/usr/bin/env bash
# Deploys Mallow to a Stellar network and writes deployments/<network>.json.
#
# Usage:
#   YIELD=blend ./scripts/deploy.sh   # use the real Blend testnet pool and its USDC
#   YIELD=mock  ./scripts/deploy.sh   # own test USDC + the mock Blend pool (fallback)
#   VAULT=protected ./scripts/deploy.sh   # contracts/vault, which protects lenders,
#                                     # written to deployments/<network>-protected.json
#
# Environment (all optional):
#   NETWORK       testnet (default)
#   ADMIN         stellar CLI identity used as deployer/admin (default: mallow-admin)
#   PERIOD_SECS   length of one sales period (default 3600 = 1 hour, so the
#                 advance flow can be demoed in a day; production would use 604800)
#   BLEND_POOL / BLEND_USDC   override the Blend addresses read from blend-utils
#   FX_ORACLE     Reflector fiat oracle for local-currency prices (testnet default below)
#   LATE_SECS / WRITE_OFF_SECS   late rules of the protected vault (1 and 7 days)
#   OUT           file to write
#   CCTP          on testnet, 1 (default) also runs scripts/deploy-cctp.sh; 0 skips it
#
# Creating and funding the admin identity is a separate, explicit step:
#   stellar keys generate mallow-admin --network testnet --fund
set -euo pipefail
cd "$(dirname "$0")/.."

NETWORK="${NETWORK:-testnet}"
# Identities created before the rename are called tillfront-admin.
if [ -z "${ADMIN:-}" ]; then
  ADMIN=mallow-admin
  if ! stellar keys address mallow-admin >/dev/null 2>&1 && stellar keys address tillfront-admin >/dev/null 2>&1; then
    ADMIN=tillfront-admin
  fi
fi
YIELD="${YIELD:-blend}"
PERIOD_SECS="${PERIOD_SECS:-3600}"
# Reflector fiat exchange rates (SEP-40, base USD) on testnet.
FX_ORACLE="${FX_ORACLE:-$([ "$NETWORK" = testnet ] && echo CCSSOHTBL3LEWUCBBEB5NJFC2OKFRC74OWEIJIZLRJBGAAU4VMU5NV4W)}"
VAULT="${VAULT:-capital}"
NAME=$([ "$VAULT" = protected ] && echo "$NETWORK-protected" || echo "$NETWORK")
OUT="${OUT:-deployments/$NAME.json}"
BLEND_CONTRACTS_URL="https://raw.githubusercontent.com/blend-capital/blend-utils/main/testnet.contracts.json"

# Capital vault terms (see README "Advance terms").
CAPITAL_CONFIG='{"fee_bps":600,"repay_bps":1000,"limit_bps":5000,"window_periods":4,"min_active_periods":2,"max_advance":"50000000000"}'
CAPITAL_WASM=wasm/tillfront_capital.wasm
SUFFIX=""
if [ "$VAULT" = protected ]; then
  CAPITAL_WASM=wasm/mallow_vault.wasm
  SUFFIX="-protected"
  # A first advance is at most 50 USDC. One shop can hold 5% of the vault and all shops 70%.
  # A fifth of each fee goes to the reserve until it holds 10% of the vault.
  CAPITAL_CONFIG="${CAPITAL_CONFIG%\}},\"first_advance\":\"500000000\",\"trust_after_secs\":$PERIOD_SECS,\"max_shop_bps\":500,\"max_lent_bps\":7000,\"reserve_bps\":2000,\"reserve_target_bps\":1000,\"late_after_secs\":${LATE_SECS:-86400},\"write_off_after_secs\":${WRITE_OFF_SECS:-604800}}"
fi

say() { printf '\n== %s\n' "$*"; }

if ! stellar keys address "$ADMIN" >/dev/null 2>&1; then
  echo "Identity '$ADMIN' not found. Create and fund it first:"
  echo "  stellar keys generate $ADMIN --network $NETWORK --fund"
  exit 1
fi
ADMIN_ADDR=$(stellar keys address "$ADMIN")
echo "network=$NETWORK admin=$ADMIN_ADDR yield=$YIELD period=${PERIOD_SECS}s"

say "Building contracts"
./scripts/build.sh >/dev/null

invoke() { stellar contract invoke --network "$NETWORK" --source-account "$ADMIN" --id "$1" -- "${@:2}"; }

# ---------------------------------------------------------------- token + pool
if [ "$YIELD" = "blend" ]; then
  say "Reading Blend testnet addresses"
  BLEND_JSON=$(curl -fsSL "$BLEND_CONTRACTS_URL")
  BLEND_POOL="${BLEND_POOL:-$(echo "$BLEND_JSON" | node -e "const j=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log((j.ids||j).TestnetV2||'')")}"
  BLEND_USDC="${BLEND_USDC:-$(echo "$BLEND_JSON" | node -e "const j=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log((j.ids||j).USDC||'')")}"
  [ -n "$BLEND_POOL" ] && [ -n "$BLEND_USDC" ] || { echo "Could not read Blend addresses; set BLEND_POOL and BLEND_USDC"; exit 1; }
  # Sanity check: the pool must list this token as a reserve.
  if ! invoke "$BLEND_POOL" get_reserve --asset "$BLEND_USDC" >/dev/null 2>&1; then
    echo "Blend pool $BLEND_POOL has no reserve for $BLEND_USDC (testnet reset?). Use YIELD=mock."
    exit 1
  fi
  TOKEN="$BLEND_USDC"
  POOL="$BLEND_POOL"
  TOKEN_KIND="blend-testnet-usdc"
else
  say "Deploying own test USDC (TUSDC, admin can mint)"
  TOKEN=$(stellar contract asset deploy --network "$NETWORK" --source-account "$ADMIN" \
    --asset "TUSDC:$ADMIN_ADDR" 2>/dev/null || stellar contract id asset --network "$NETWORK" --asset "TUSDC:$ADMIN_ADDR")
  say "Deploying mock Blend pool"
  POOL=$(stellar contract deploy --network "$NETWORK" --source-account "$ADMIN" \
    --wasm wasm/tillfront_mock_blend.wasm --alias "mallow-mock-blend$SUFFIX" \
    -- --admin "$ADMIN_ADDR" --asset "$TOKEN")
  TOKEN_KIND="own-test-usdc"
fi
echo "token=$TOKEN pool=$POOL"

# ------------------------------------------------------------------ contracts
say "Deploying Capital vault"
CAPITAL=$(stellar contract deploy --network "$NETWORK" --source-account "$ADMIN" \
  --wasm "$CAPITAL_WASM" --alias "mallow-capital$SUFFIX" \
  -- --admin "$ADMIN_ADDR" --token "$TOKEN" --config "$CAPITAL_CONFIG")
echo "capital=$CAPITAL"

say "Uploading Till wasm"
TILL_HASH=$(stellar contract upload --network "$NETWORK" --source-account "$ADMIN" --wasm wasm/tillfront_till.wasm)
echo "till_wasm_hash=$TILL_HASH"

say "Deploying Factory"
FACTORY_CONFIG=$(printf '{"till_wasm_hash":"%s","token":"%s","capital":"%s","pool":"%s","period_secs":%s}' \
  "$TILL_HASH" "$TOKEN" "$CAPITAL" "$POOL" "$PERIOD_SECS")
FACTORY=$(stellar contract deploy --network "$NETWORK" --source-account "$ADMIN" \
  --wasm wasm/tillfront_factory.wasm --alias "mallow-factory$SUFFIX" \
  -- --admin "$ADMIN_ADDR" --config "$FACTORY_CONFIG")
echo "factory=$FACTORY"

say "Linking Capital -> Factory"
invoke "$CAPITAL" set_factory --factory "$FACTORY" >/dev/null

# Ledger to start event indexing from (the keeper/indexer read events after it).
LEDGER=$(node -e "
fetch(process.argv[1],{method:'POST',headers:{'Content-Type':'application/json'},body:'{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getLatestLedger\"}'})
  .then(r=>r.json()).then(j=>console.log(j.result.sequence))" "${RPC_URL:-https://soroban-testnet.stellar.org}" 2>/dev/null || echo 0)

mkdir -p deployments
cat > "$OUT" <<JSON
{
  "network": "$NETWORK",
  "deployedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "startLedger": ${LEDGER:-0},
  "admin": "$ADMIN_ADDR",
  "yield": "$YIELD",
  "tokenKind": "$TOKEN_KIND",
  "token": "$TOKEN",
  "pool": "$POOL",
  "capital": "$CAPITAL",
  "factory": "$FACTORY",
  "tillWasmHash": "$TILL_HASH",
  "periodSecs": $PERIOD_SECS,
  "fxOracle": "$FX_ORACLE",
  "capitalConfig": $CAPITAL_CONFIG
}
JSON
say "Done -> $OUT"
cat "$OUT"

if [ "$VAULT" = protected ]; then
  # Same till token, so the swap that is already deployed works here too.
  node -e "
const fs=require('fs'),d=JSON.parse(fs.readFileSync('$OUT','utf8')),main='deployments/$NETWORK.json';
const m=fs.existsSync(main)&&JSON.parse(fs.readFileSync(main,'utf8'));
if(m&&m.token===d.token&&m.cctp){d.cctp=m.cctp;fs.writeFileSync('$OUT',JSON.stringify(d,null,2)+'\n');}"
elif [ "$NETWORK" = testnet ] && [ "${CCTP:-1}" = 1 ]; then
  ./scripts/deploy-cctp.sh
fi
