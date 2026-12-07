#!/usr/bin/env bash
# Measure requests/s and latency of a running `monapablock serve` with autocannon.
# Usage: ADDR=<address with assets> bash scripts/bench.sh [base-url]
# Each case runs DURATION seconds with CONNECTIONS concurrent connections.
# Cases: a cached JSON-RPC method (no upstream after the first call), the /v2 proxy and the
# Esplora adapter (address index). Responses are cached until the next block, so these measure
# monapablock itself. To measure core behind the proxy, start `serve` with MB_V2_CACHE_MB=0
# (and MB_RATE_LIMIT=0) and look at the /v2 case.
set -u
URL="${1:-http://127.0.0.1:4100}"
ADDR="${ADDR:?set ADDR to an address with some balances}"
DURATION="${DURATION:-15}"
CONNECTIONS="${CONNECTIONS:-20}"
AC=(npx -y autocannon -d "$DURATION" -c "$CONNECTIONS")

rpc() {
  "${AC[@]}" -m POST -H "content-type=application/json" \
    -b "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":$2}" "$URL/api/"
}

echo "== is_ready (no upstream)";                 rpc is_ready '{}'
echo "== get_normalized_balances (cached)";      rpc get_normalized_balances "{\"addresses\":[\"$ADDR\"]}"
echo "== /v2/addresses/<a>/balances (proxy)";     "${AC[@]}" "$URL/v2/addresses/$ADDR/balances?limit=100"
echo "== /esplora/address/<a>/utxo (cached)";    "${AC[@]}" "$URL/esplora/address/$ADDR/utxo"
