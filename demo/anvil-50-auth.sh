#!/usr/bin/env bash
# ANTI EIP-7702 demo: 50 authorizations, one EOA, one transaction.
#
# This replays the Binance Oct 2026 pattern (P5) on a local Anvil chain:
# a single type-4 transaction carries 50 sequential authorizations from
# one victim EOA to one freshly deployed sweeper. The watcher must flag
# it as CRITICAL mass-authorization within seconds, live on the dashboard.
#
# Run from the repo root:  bash demo/anvil-50-auth.sh
# Requires: Foundry (anvil, cast, forge), node, and repo deps installed.
# Everything runs locally. The keys below are Anvil's public test keys
# (test mnemonic), never real keys. No real funds anywhere.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
RPC_URL="http://127.0.0.1:8545"
PORT="3003"
MNEMONIC="test test test test test test test test test test test junk"

for cmd in anvil cast forge node python3 curl; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "missing: $cmd" >&2; exit 1; }
done
[ -x "$REPO/node_modules/.bin/tsx" ] || { echo "run npm install first (tsx not found in node_modules)" >&2; exit 1; }
if curl -s -m 2 "$RPC_URL" >/dev/null 2>&1; then
  echo "something already listens on 8545, stop it first" >&2; exit 1
fi
if curl -s -m 2 "http://127.0.0.1:$PORT/api/eip7702-alerts" >/dev/null 2>&1; then
  echo "something already listens on $PORT, stop it first" >&2; exit 1
fi

ANVIL_PID=""
SERVER_PID=""
cleanup() {
  # Kill whole process groups: npx spawns node as a child, and killing
  # only the wrapper leaves the server behind holding the port.
  [ -n "$SERVER_PID" ] && kill -- -"$SERVER_PID" 2>/dev/null || true
  [ -n "$ANVIL_PID" ] && kill -- -"$ANVIL_PID" 2>/dev/null || true
}
trap cleanup EXIT

echo "== 1. start anvil =="
setsid anvil --port 8545 --silent > /tmp/anti-demo-anvil.log 2>&1 < /dev/null &
ANVIL_PID=$!
sleep 3

echo "== 2. build + deploy placeholder sweeper =="
forge build --root "$REPO/demo" >/dev/null 2>&1
BYTECODE=$(python3 -c "import json; print(json.load(open('$REPO/demo/out/Sweeper.sol/Sweeper.json'))['bytecode']['object'])")
OP_KEY=$(cast wallet private-key --mnemonic "$MNEMONIC" --mnemonic-index 1 2>/dev/null | tail -1)
VICTIM_KEY=$(cast wallet private-key --mnemonic "$MNEMONIC" --mnemonic-index 0 2>/dev/null | tail -1)
VICTIM=$(cast wallet address --mnemonic "$MNEMONIC" --mnemonic-index 0 2>/dev/null | tail -1)
SWEEPER=$(cast send --rpc-url "$RPC_URL" --private-key "$OP_KEY" --create "$BYTECODE" 2>&1 | grep -oE "0x[0-9a-fA-F]{40}" | head -1)
[ -n "$SWEEPER" ] || { echo "sweeper deploy failed" >&2; exit 1; }
echo "sweeper: $SWEEPER"
echo "victim:  $VICTIM"

echo "== 3. start watcher (RPC points at anvil) =="
cd "$REPO"
# RPC_URL_FALLBACK is set to the same Anvil URL on purpose: if Anvil
# dies, the watcher must fail fast instead of silently falling back to
# mainnet and polling real blocks.
setsid env RPC_URL="$RPC_URL" RPC_URL_FALLBACK="$RPC_URL" PORT="$PORT" npx tsx src/index.ts > /tmp/anti-demo-server.log 2>&1 < /dev/null &
SERVER_PID=$!
sleep 6

echo "== 4. sign 50 authorizations (nonces 0..49) and send one type-4 tx =="
AUTH_ARGS=()
for n in $(seq 0 49); do
  AUTH_ARGS+=(--auth "$(cast wallet sign-auth --rpc-url "$RPC_URL" --private-key "$VICTIM_KEY" --nonce "$n" "$SWEEPER" 2>/dev/null | tail -1)")
done
TX=$(cast send --rpc-url "$RPC_URL" --private-key "$OP_KEY" "${AUTH_ARGS[@]}" --gas-limit 2000000 "$VICTIM" --value 0 2>&1)
TXHASH=$(echo "$TX" | grep -E "^transactionHash" | awk '{print $2}')
echo "type-4 tx: $TXHASH"
echo "$TX" | grep -E "^type|^status" || true

echo "== 5. delegation landed? =="
cast code --rpc-url "$RPC_URL" "$VICTIM"

echo "== 6. wait for the watcher poll, then read the alert =="
ALERT=""
for _ in 1 2 3; do
  sleep 15
  ALERT=$(curl -s "http://127.0.0.1:$PORT/api/eip7702-alerts?limit=50" \
    | python3 -c "
import json, sys
data = json.load(sys.stdin)
want = [a for a in data.get('alerts', []) if a.get('kind') == 'mass-authorization' and a.get('delegate', '').lower() == '$SWEEPER'.lower()]
print(json.dumps(want[0], indent=2) if want else '')
")
  [ -n "$ALERT" ] && break
done

if [ -z "$ALERT" ]; then
  echo "no mass-authorization alert appeared (check /tmp/anti-demo-server.log)" >&2
  exit 1
fi
echo "$ALERT"
echo
echo "Money shot: CRITICAL mass-authorization, 50 auths, one EOA, one transaction."
echo "Dashboard was live at http://127.0.0.1:$PORT during the run (now stopped)."
