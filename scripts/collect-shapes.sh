#!/usr/bin/env bash
# monapablock M2: collect response shapes from core v11 (v2/v1), counterblock (v9) and indexd.
# Usage:  ADDR=<busy address> bash m2_collect.sh
# Output: ./m2_collect/ and m2_collect.tar.gz
# The results are kept, trimmed, in test/fixtures/m2/ (see its README).
# Edit the URLs below if yours differ. No passwords are needed or recorded.
set -u

CORE="${CORE:-http://127.0.0.1:5030}"          # core v11 API v2 (--api-port)
CORE_RPC="${CORE_RPC:-http://127.0.0.1:5130}"  # core v11 API v1 JSON-RPC (--rpc-port; only with --enable-api-v1)
CORE_RPC_AUTH="${CORE_RPC_AUTH:-}"             # user:password when core has --rpc-password
CB="${CB:-http://127.0.0.1:4100/api/}"          # counterblock v9 JSON-RPC
INDEXD="${INDEXD:-http://127.0.0.1:8432}"       # indexd REST
ADDR="${ADDR:?set ADDR to an address with many txs and some assets}"
ASSET="${ASSET:-XMP}"                           # an asset with issuances (a named one is better)
OUT=./m2_collect

mkdir -p "$OUT"
: > "$OUT/_index.tsv"

get() { # name url
  local code
  code=$(curl -sS -m 60 -o "$OUT/$1.json" -w '%{http_code}\t%{time_total}' "$2" 2>"$OUT/$1.err")
  printf '%s\t%s\t%s\n' "$1" "$code" "$2" >> "$OUT/_index.tsv"
  [ -s "$OUT/$1.err" ] || rm -f "$OUT/$1.err"
}
post() { # name url body
  local code auth=()
  [ -n "${CORE_RPC_AUTH:-}" ] && [[ "$2" == "$CORE_RPC"* ]] && auth=(-u "$CORE_RPC_AUTH")
  code=$(curl -sS -m 60 "${auth[@]}" -o "$OUT/$1.json" -w '%{http_code}\t%{time_total}' \
    -H 'Content-Type: application/json' -d "$3" "$2" 2>"$OUT/$1.err")
  printf '%s\t%s\t%s\t%s\n' "$1" "$code" "$2" "$3" >> "$OUT/_index.tsv"
  [ -s "$OUT/$1.err" ] || rm -f "$OUT/$1.err"
}
cb() { post "cb_$1" "$CB" "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":$2}"; }
pick() { python3 -c 'import json,sys
try:
  d=json.load(open(sys.argv[1])); print(eval("d"+sys.argv[2]))
except Exception: print("")' "$OUT/$1.json" "$2"; }

echo "== core v2"
get v2_root            "$CORE/v2/"
get v2_healthz         "$CORE/v2/healthz"
get v2_blocks_last     "$CORE/v2/blocks/last"
BH=$(pick v2_blocks_last "['result']['block_hash']")
get v2_addr_balances   "$CORE/v2/addresses/$ADDR/balances?verbose=true&limit=5"
get v2_addrs_balances  "$CORE/v2/addresses/balances?addresses=$ADDR&verbose=true&limit=5"
get v2_addr_txs        "$CORE/v2/addresses/$ADDR/transactions?verbose=true&limit=5"
TX=$(pick v2_addr_txs "['result'][0]['tx_hash']")
get v2_addr_orders     "$CORE/v2/addresses/$ADDR/orders?status=open&verbose=true&limit=5"
get v2_asset           "$CORE/v2/assets/$ASSET?verbose=true"
get v2_asset_issuances "$CORE/v2/assets/$ASSET/issuances?verbose=true&limit=5"
get v2_assets          "$CORE/v2/assets?verbose=true&limit=3"
get v2_orders_open     "$CORE/v2/orders?status=open&verbose=true&limit=3"
get v2_orders_pair     "$CORE/v2/orders/XMP/MONA?status=open&verbose=true&limit=5"
get v2_orders_pair_m   "$CORE/v2/orders/XMP/MONA/matches?verbose=true&limit=3"
get v2_burns           "$CORE/v2/burns?verbose=true&limit=3"
get v2_dispenses       "$CORE/v2/dispenses?verbose=true&limit=3"
get v2_events          "$CORE/v2/events?limit=3"
get v2_mempool_events  "$CORE/v2/mempool/events?limit=3"
get v2_tx              "$CORE/v2/transactions/$TX?verbose=true"
get v2_btc_tx          "$CORE/v2/bitcoin/transactions/$TX?verbose=true"
get v2_btc_tx_plain    "$CORE/v2/bitcoin/transactions/$TX"
get v2_btc_fee         "$CORE/v2/bitcoin/estimatesmartfee"
get v2_btc_mempoolinfo "$CORE/v2/bitcoin/getmempoolinfo"
get v2_btc_utxos       "$CORE/v2/bitcoin/addresses/$ADDR/utxos"
get v2_bad_route       "$CORE/v2/no_such_route"
post v1_running_info   "$CORE_RPC/" '{"jsonrpc":"2.0","id":1,"method":"get_running_info","params":{}}'
post v1_get_balances   "$CORE_RPC/" "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"get_balances\",\"params\":{\"filters\":[{\"field\":\"address\",\"op\":\"==\",\"value\":\"$ADDR\"}],\"limit\":3}}"
post v1_api_path       "$CORE_RPC/api/" '{"jsonrpc":"2.0","id":1,"method":"get_running_info","params":{}}'
post v1_sql            "$CORE_RPC/" '{"jsonrpc":"2.0","id":1,"method":"sql","params":{"query":"select 1"}}'
curl -sS -m 10 -D "$OUT/v2_headers.txt" -o /dev/null "$CORE/v2/blocks/last"

echo "== indexd"
get ix_status          "$INDEXD/status"
get ix_utxos           "$INDEXD/a/$ADDR/utxos"
get ix_txs             "$INDEXD/a/$ADDR/txs"
get ix_txs_verbose     "$INDEXD/a/$ADDR/txs?verbose=1"
get ix_txs_page        "$INDEXD/a/$ADDR/txs?verbose=1&page=1&per_page=3"
get ix_txos            "$INDEXD/a/$ADDR/txos"
get ix_pubkey          "$INDEXD/a/$ADDR/pubkey"
get ix_balance         "$INDEXD/a/$ADDR/balance"

echo "== counterblock (v9)"
get cb_status_get      "$CB"
cb is_ready '{}'
cb get_chain_block_height '{}'
cb get_insight_block_info "{\"block_hash\":\"$BH\"}"
cb get_optimal_fee_per_kb '{}'
cb get_chain_txns_status "{\"txn_hashes\":[\"$TX\"]}"
cb get_script_pub_key "{\"tx_hash\":\"$TX\",\"vout_index\":0}"
cb get_chain_address_info "{\"addresses\":[\"$ADDR\"],\"with_uxtos\":true,\"with_last_txn_hashes\":4}"
cb get_pubkey_for_address "{\"address\":\"$ADDR\"}"
cb get_normalized_balances "{\"addresses\":[\"$ADDR\"]}"
cb get_escrowed_balances "{\"addresses\":[\"$ADDR\"]}"
cb get_owned_assets "{\"addresses\":[\"$ADDR\"]}"
cb get_raw_transactions "{\"address\":\"$ADDR\",\"limit\":5}"
cb get_burns '{"limit":3}'
cb get_dispenses '{"limit":3}'
cb get_assets_info "{\"assetsList\":[\"$ASSET\",\"XMP\"]}"
cb get_asset_history "{\"asset\":\"$ASSET\"}"
cb get_last_n_messages '{"count":5}'
MI=$(pick cb_get_last_n_messages "['result'][-1]['_message_index']")
cb get_messagefeed_messages_by_index "{\"message_indexes\":[${MI:-1}]}"
cb proxy_to_counterpartyd '{"method":"get_running_info","params":{}}'
cb get_trade_history '{"asset1":"XMP","asset2":"MONA","limit":5}'
cb get_market_trades '{"asset1":"XMP","asset2":"MONA","limit":5}'
cb get_market_orders '{"asset1":"XMP","asset2":"MONA"}'
cb get_order_book_simple '{"asset1":"XMP","asset2":"MONA"}'
cb get_order_book_buysell '{"buy_asset":"XMP","sell_asset":"MONA"}'
cb get_preferences '{"wallet_id":"x"}'
cb no_such_method '{}'
post cb_err_array_params "$CB" '{"jsonrpc":"2.0","id":1,"method":"is_ready","params":[]}'
post cb_err_no_id        "$CB" '{"jsonrpc":"2.0","method":"is_ready","params":{}}'
curl -sS -m 10 -D "$OUT/cb_headers.txt" -o /dev/null -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"is_ready","params":{}}' "$CB"

echo "== core process (WSGI options)"
ps -eo args | grep -E 'counterparty-server|counterpartycore' | grep -v grep \
  | sed -E 's/(--[a-z-]*(password|user)[= ])[^ ]*/\1***/g' > "$OUT/_core_args.txt"
nproc > "$OUT/_nproc.txt"

# Trim very large bodies so the archive stays small
find "$OUT" -name '*.json' -size +512k -exec sh -c 'head -c 524288 "$1" > "$1.tmp" && mv "$1.tmp" "$1"' _ {} \;
tar czf m2_collect.tar.gz "$OUT"
echo "done: m2_collect.tar.gz"; column -t -s $'\t' "$OUT/_index.tsv" | cut -c1-140
