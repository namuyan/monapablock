# M2 の参照データ（応答の形）

2026-12-06（mainnet、高さ 4,181,685 付近）に集めた実際の応答。`serve`（M2）の互換メソッド、v2 の proxy、Esplora アダプタの実装とテストで「形」の基準に使う。

| 接頭辞 | 取得元 |
|---|---|
| `v2_` | counterparty-core v11.5.0（Monaparty fork）の API v2 |
| `ix_` | indexd-server の REST |
| `cb_` | 公開中の counterblock（`1.4.2+mona001`、v9）の JSON-RPC |

- `_index.tsv`: 各ファイルの HTTP ステータス、応答時間（秒）、パス、送った本文。ホスト名は除いた。
- `*_headers.txt`: 応答ヘッダ（CDN が付けたものは除いた）。
- 長い配列（11 件以上）は先頭 5 件に切った: `cb_get_normalized_balances`（元 560 件）、`cb_get_owned_assets`（14）、`cb_get_chain_address_info` の `last_txns`（539）・`uxtos`（13）、`ix_txs`・`ix_txos`（539）、`ix_utxos`（13）。
- `ip` の値は `203.0.113.1` に置き換えた。それ以外は受け取ったまま（数値の書き方も元のまま）。
- 対象のアドレス・資産・tx はチェーン上の公開データ。

## 分かったこと

### core（v11）

1. **v1（JSON-RPC）は既定で無効**。fork の core は `--enable-api-v1` を付けたときだけ v1 のサーバを `--rpc-port`（既定 mainnet 5130、testnet4 15130、`--rpc-host` の既定は 127.0.0.1）で起動する。無効のときは `--rpc-port` を指定しても LISTEN せず、API ポートの `/v1/`・`/api/`・`/rpc/` も 404。`--rpc-password` を付けると Basic 認証（ユーザー名の既定 `rpc`）。monapablock の `proxy_to_counterpartyd` は任意の機能で、v1 の URL を設定したときだけ転送する。
   - `v1_running_info.json` は `--enable-api-v1` で起動して取った `get_running_info`。v9 の応答（`cb_proxy_to_counterpartyd.json`）と比べ、`bitcoind_blocks_behind`・`bitcoind_caught_up`・`dockerized`・`force_enabled`・`running_signet`・`running_testnet4`・`uptime`、`last_block.transaction_count` が増え、`indexd_blocks_behind`・`indexd_caught_up`・`running_testcoin` が無い。`difficulty` は整数（v9 は浮動小数）、`version_major` は 11。
2. 存在しないルートは 404 `{"error": "Not found"}`。Electrs を設定していないと `/v2/bitcoin/addresses/<a>/utxos` は 400 `{"error": "Electrs server not configured"}`。
3. v2 の応答ヘッダ: `Cache-Control: public, max-age=60`、`X-Bitcoin-Height`、`X-Counterparty-Height`、`X-Counterparty-Ready`、`X-Counterparty-Version`、`X-Ledger-State`、CORS は全部 `*`。proxy はこれらをそのまま返す。
4. `/v2/bitcoin/estimatesmartfee` は sat/kB の整数（`{"result": 2536}`）。counterblock の `get_optimal_fee_per_kb` は `{"low_priority": 2536, "optimal": 2536}` で、同じ値を 2 つ並べるだけでよい。
5. `/v2/bitcoin/transactions/<h>` は `verbose` の有無で同じ形（monacoind の `getrawtransaction` の verbose 形）。
6. 測定時の core は `--no-mempool` で動いていたので `/v2/mempool/events` は空。
7. 応答時間はどれも 30 ms 未満（発行履歴 27 ms、それ以外は数 ms）。

### indexd

1. `/a/<a>/utxos`: `txId`（大文字 I）・`vout`・`height`・`value`（satoshi）・`coinbase`・`confirmations` の配列。
2. `/a/<a>/txs`: 素のままだと生の tx（hex）の配列。`verbose=1` で monacoind の verbose 形（`height` 付き）。**並びは古い順**。`page`・`per_page` を付けると `{"txs": [...], "tx_count": 539}`。**vin に prevout は無い**（`txid`・`vout`・`scriptSig`・`sequence` だけ）。Esplora の txs（新しい順、25 件ずつ、vin に prevout）にするには並べ替えと prevout の補完が要る。
3. `/a/<a>/txos`: txid の配列。`/a/<a>/balance`: satoshi の数値だけ。`/status`: `chainBlock`・`indexBlock`・`network`・`blocksBehind`・`ready`。
4. **稼働中の indexd には `/a/<a>/pubkey` が無い**（Express の 404 HTML）。`get_pubkey_for_address` は vin の scriptSig から公開鍵を取り出すなど別の方法で実装する。

### counterblock（v9）

1. **params が配列でも受け付けた**（`params: []` で `is_ready` が正常に返る）。monapablock も配列（空配列を含む）を受けるかは要判断。
2. `id` が無いと、`jsonrpc` で包まない `{"message": "Invalid Request", "data": "Invalid JSON-RPC 2.0 request format", "code": -32600}`（HTTP 200）。
3. 無いメソッドは `{"message": "Method not found", "code": -32601}`。
4. `get_preferences` は既に `false` を返すだけ。`get_trade_history` は約定が無いと `false`。
5. `get_burns`・`get_dispenses` は address か block（dispenses は asset も可）が必須。無いと `Server error`（`address or block must be set.` など）。
6. `get_insight_block_info` は壊れている（`AttributeError: … has no attribute 'getBlockInfo'`）。
7. `get_chain_txns_status` は承認済みの tx でも `confirmations: 0`・`blockhash: 0`・`blocktime: 0` を返した（不具合）。
8. 状態 JSON（`GET`）のキー: `counterparty-server`、`counterparty-server_ver`、`counterparty-server_last_block`、`counterparty-server_last_message_index`、`counterparty-server_caught_up`、`counterparty-server_check_elapsed`、`counterblock`、`counterblock_ver`、`counterblock_cur_block`、`counterblock_last_processed_block`、`counterblock_last_message_index`、`counterblock_caught_up`、`counterblock_check_elapsed`、`counterblock_error`、`ERROR`。
9. 遅いメソッド: `get_raw_transactions` 36 秒、`get_assets_info` 10 秒、`get_chain_address_info` 2 秒。
