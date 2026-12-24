# API 仕様

monapablock が外に出す API の一覧です。counterblock（Monaparty v9）からの乗り換えで変わる点は [MIGRATION.md](MIGRATION.md)、設置のしかたは [DEPLOY.md](DEPLOY.md) を見てください。

| パス                          | 内容                                                     | 既定                         |
| ----------------------------- | -------------------------------------------------------- | ---------------------------- |
| `POST /api`・`/api/`          | counterblock 互換の JSON-RPC 2.0                         | 有効                         |
| `GET /api`・`/api/`           | counterblock と同じキーの状態 JSON                       | 有効                         |
| `GET /healthz`                | 追いついているか                                         | 有効                         |
| `/v2/*`                       | counterparty-core の API v2 への proxy                   | 有効                         |
| `GET /esplora/address/<a>/…`  | Esplora 形式の UTXO・取引                                | 有効                         |
| `GET /ipfs/<cid>[/<path>]`    | チェーン上の CID の中身（kubo から）                     | 無効（`MB_IPFS`）            |
| `GET /thumb/<cid>.webp`       | モナカードの画像の縮小版                                 | 無効（`MB_IPFS`）            |
| `POST /api/upload_image`      | モナカード 2.0 の画像のアップロード（card.mona.jp 互換） | 無効（`MB_MONACARD_UPLOAD`） |
| `GET /ui/`・`/ui/config.json` | Web UI と、その設定                                      | 有効                         |
| `GET /`・`/robots.txt`        | このサーバーの機能の一覧（HTML）、検索エンジンの拒否     | 有効                         |

数量はすべて整数（分割可能な資産は 1 = 10⁻⁸）です。2⁵³ を超える整数も、JSON の数値のまま丸めずに返します（JavaScript で読むときは `JSON.parse` では桁が落ちるので注意。UI の `ui/lib/json.js` が例）。

## 1. 共通

### 1-1. レート制限

接続元の IP ごとに、30 秒あたりの回数で数えます（`MB_TRUST_PROXY` でリバースプロキシのヘッダーから IP を取る。DEPLOY.md）。

| 対象                  | 設定                                   | 既定 |
| --------------------- | -------------------------------------- | ---- |
| JSON-RPC と状態 JSON  | `MB_CB_RATE_LIMIT`                     | 60   |
| `/v2/*`・`/esplora/*` | `MB_RATE_LIMIT`                        | 30   |
| `/ipfs/`              | `MB_IPFS_RATE_LIMIT`                   | 30   |
| `/thumb/`             | `MB_THUMB_RATE_LIMIT`                  | 200  |
| `/api/upload_image`   | `MB_UPLOAD_RATE_LIMIT`（1 時間あたり） | 10   |

- 応答に `x-ratelimit-limit`・`x-ratelimit-reset`（秒）を付けます。超えると HTTP 429 と `retry-after`。本文は JSON-RPC なら `{"jsonrpc":"2.0","error":{"code":-32000,"message":"Too many requests: …"},"id":null}`、それ以外は `{"error":"Too many requests: …"}`。
- `MB_RATE_LIMIT_EXEMPT`（既定は 127.0.0.1・::1）の IP は数えません。

### 1-2. CORS

| 対象                         | 設定                       | 既定                          |
| ---------------------------- | -------------------------- | ----------------------------- |
| JSON-RPC・状態 JSON・`/v2/*` | `MB_CORS_ALLOW_ORIGIN`     | `*`（`none` で付けない）      |
| `/esplora/*`                 | `MB_ESPLORA_CROSS_SITE`    | `true`（`*`）                 |
| `/thumb/*`                   | `MB_THUMB_CROSS_SITE`      | `true`（`*`）                 |
| `/ipfs/*`                    | `MB_IPFS_PROXY_CROSS_SITE` | `false`（他サイトからは 403） |

### 1-3. 追いついていないとき

`index` が先端（Monacoin Core の高さ −1）に追いつくまで、JSON-RPC は counterblock と同じく **HTTP 525** を返します。

```json
{
  "message": "Server error",
  "data": "Server is not caught up. Please try again later.",
  "code": -32000
}
```

`monapablock.db` が無い・開けない（`index` をまだ動かしていない、開発版の DB）間は、JSON-RPC と状態 JSON が **HTTP 503**（`data` は `index is not available: …`）です。`/esplora/*`・`/v2/*`・`/thumb/`・`/ui/` はその間も動きます。

core が一時的に答えないときは、最後に取れた状態を `MB_CORE_STALE_MS`（既定 60 秒）だけ使い続け、その間は手元で答えられるメソッドを 525 にしません。

### 1-4. v9 との照合（`MB_V9_URL`）

移行期間中は Monaparty v9 を参照実装とし、v11 の台帳が v9 と違ったら v11 側の誤りとみなします。`MB_V9_URL` に v9 の counterblock の JSON-RPC（例 `https://monapa.electrum-mona.org/_api`）を設定すると、`serve` が `MB_V9_INTERVAL_MS`（既定 90 秒）ごとに直近 `MB_V9_DEPTH`（既定 10）ブロックの `ledger_hash`・`txlist_hash` を比べます。未設定なら照合しません。

- v9 へは 1 回に 2 リクエスト（`proxy_to_counterpartyd` の `get_running_info` と `get_blocks`）。ワーカーが複数でも照合は 1 か所（親プロセス）で行います。
- 比べるのは両方で `block_hash` が同じブロックだけです。違うときは再編成の途中とみなして待ち、毎回直近のブロックを取り直すので、入れ替わったブロックも比べ直されます。
- 台帳のハッシュは前のブロックのハッシュを含むため、一度違うと直して reparse するまで以降のブロックもずっと違います。違いは `MB_V9_MISMATCH_CHECKS`（既定 3）回続けて、かつ最初に見えてから `MB_V9_MISMATCH_MIN`（既定 5）分以上続いたら確定し（キャッシュや公開ノードの一時的な不調による食い違いを除く。照合に失敗した回は数えず、続きも途切れない）、一致に戻れば自動で解除します。

API を止めるのは次のときです。

| 状態（`status`）   | いつ止めるか                                                                                                                                                                                                                           |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mismatch`         | 同じブロックで `ledger_hash` か `txlist_hash` が違う（既定は 3 回続けて、かつ 5 分以上）。v9 が落ちても解除しない                                                                                                                      |
| `unreachable`      | v9 が答えない・エラーを返す状態が `MB_V9_ERROR_GRACE_MIN`（既定 60 分）続いた                                                                                                                                                          |
| `lagging`          | v9 が 3 ブロックより多く遅れている、または比べられるブロックが無い状態が `MB_V9_LAG_GRACE_MIN`（既定 240 分）続いた                                                                                                                    |
| `behind`           | v11（このサーバー）が v9 より 3 ブロックより多く遅れている状態が `MB_V9_BEHIND_GRACE_MIN`（既定 15 分）続いた。Monacoin Core がネットワークから切り離されると、止まった高さの古いブロックは一致し続けるので、v9 の高さとの差で見分ける |
| `core_unreachable` | counterparty-core が照合に答えない状態が `MB_V9_BEHIND_GRACE_MIN` 続いた                                                                                                                                                               |

止めている間は、JSON-RPC が HTTP 503 と `{"jsonrpc":"2.0","error":{"code":-32000,"message":"Stopped by the v9 reference check: …","data":{"v9_guard":{…}}},"id":null}`、`/v2/*` などは HTTP 503 と `{"error":"Stopped by the v9 reference check: …","v9_guard":{…}}` を返します（`retry-after: 60`、`x-monapablock-v9-guard: <status>`）。状態 JSON は 503 で、`ERROR` が `v9_reference_<status>` です。

台帳を読まない次のものは止めません。止めている間も、ウォレットは MONA だけの送受金を続けられます。

- パス: `/`・`/robots.txt`・`/ui/`・`/healthz`・`/ipfs/`・`/thumb/`・`/api/upload_image`・`/esplora/*`・`/v2/bitcoin/*`（Monacoin のチェーンのデータだけ）・`/v2/`（core の情報）・`asset=MONA` の `/v2/addresses/<address>/compose/send`（MONA だけの送金の組み立て）、`OPTIONS`。パスは正規化してから判定します。
- JSON-RPC のメソッド: `is_ready`・`get_chain_block_height`・`get_chain_address_info`・`get_chain_txns_status`・`get_optimal_fee_per_kb`・`get_pubkey_for_address`・`get_script_pub_key`・`get_insight_block_info`・`broadcast_tx`（Monacoin Core・addrindex・core の `/v2/bitcoin/*` だけを読む）。

`v9_guard` の中身: `status`（`checking`・`ok`・`lagging`・`behind`・`core_unreachable`・`unreachable`・`mismatch`）、`blocking`、`reason`、`v9_height`・`v11_height`、`matched_height`（一致を確かめた最後のブロック）、`last_match_at`・`since`・`checked_at`（UNIX 秒）、`mismatch`（違ったブロックと両方のハッシュ）。

### 1-5. Monacoin Core の接続が無いとき

Monacoin Core は、接続が 0 でも取引を自分の mempool に入れて txid を返します（ネットワークには届かず、後から自動で再配信もされません）。そのため、`addrindex` が 10 秒ごとに記録する接続数が `MB_MIN_PEERS`（既定 1。regtest は 0＝確かめない）より少ない間は、取引の送信を断ります。

- `broadcast_tx`: HTTP 200、`error.code` -32000、`Monacoin Core has no connection to the network, so the transaction was not sent. …`
- `POST /v2/bitcoin/transactions`: HTTP 503 と `{"error":"…"}`（同じ文、`retry-after: 60`）。

接続数が分からないとき（`addrindex` が動いていない、記録が 1 分より古い）は断りません。

## 2. JSON-RPC（`POST /api`）

### 2-1. 作法

counterblock（Python の json-rpc）と同じ形です。

- 要求: `{"jsonrpc": "2.0", "id": 0, "method": "get_normalized_balances", "params": {"addresses": ["M…"]}}`。`id` は必須、バッチ（配列）は受け付けません。
- `params` は名前付き（オブジェクト）だけ。`[]`・`null`・省略は「引数なし」として通ります。

```sh
curl -s http://127.0.0.1:4130/api/ -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":0,"method":"get_chain_block_height","params":{}}'
```

| 場合                              | HTTP     | 本文                                                                                                                              |
| --------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 成功                              | 200      | `{"jsonrpc":"2.0","result":…,"id":…}`                                                                                             |
| JSON でない・形式の誤り・位置引数 | 200      | `{"message":"Invalid Request","data":"…","code":-32600}`（`jsonrpc` で包まない。counterblock と同じ）                             |
| 無いメソッド                      | 200      | `error.code` -32601 `Method not found`                                                                                            |
| 知らない引数・必須の引数が無い    | 200      | `error.code` -32602 `Invalid params`、`data` は `{message, args, type: "TypeError"}`                                              |
| メソッドの中の失敗                | 200      | `error.code` -32000 `Server error`、`data` は `{message, args, type}`（`type` は `Exception`・`KeyError`・`AssertionError` など） |
| 追いついていない／DB が無い       | 525／503 | 1-3                                                                                                                               |

- 時刻: 引数の `start_ts`・`end_ts` は UNIX 秒。応答の datetime は counterblock と同じく **epoch ミリ秒**（v1 の行をそのまま返す `get_market_trades`・`get_market_orders`・`get_dispenses` の `block_time`・`timestamp` は秒）。
- `message_index` は counterparty-core v11 の `event_index` です。
- 答えが引数と高さだけで決まるメソッド（市場・板・`get_normalized_balances`・`get_last_n_messages` など）は、次のブロックまでサーバー側でキャッシュします。

### 2-2. メソッド

引数の説明は Web UI の API コンソールと同じもの（`ui/lib/rpc-methods.js`）から作っています。

<!-- rpc-methods:begin (node scripts/api-doc.ts) -->

### 基本

#### `is_ready`

サーバーが追いついているか、先端の高さなど

引数なし。

#### `proxy_to_counterpartyd`

core の API v1 へそのまま転送（MB_CORE_RPC_URL を設定したときだけ）

| 引数     | 型           | 必須 | 既定値 | 説明            |
| -------- | ------------ | ---- | ------ | --------------- |
| `method` | str          |      |        | v1 のメソッド名 |
| `params` | dict \| list |      | []     | v1 の引数       |

### チェーン（Monacoin Core・addrindex）

#### `get_chain_block_height`

Monacoin Core の高さ（core から）

引数なし。

#### `get_insight_block_info`

未対応（insight は無い。エラーを返す）

| 引数         | 型  | 必須 | 既定値 | 説明               |
| ------------ | --- | ---- | ------ | ------------------ |
| `block_hash` | str | ○    |        | ブロックのハッシュ |

#### `get_chain_address_info`

アドレスの MONA の残高・UTXO・直近の取引（addrindex。未承認は mempool の写しから）

| 引数                   | 型        | 必須 | 既定値 | 説明                                                                     |
| ---------------------- | --------- | ---- | ------ | ------------------------------------------------------------------------ |
| `addresses`            | list[str] | ○    |        | アドレスのリスト                                                         |
| `with_uxtos`           | bool      |      | true   | UTXO を含める（綴りは v9 のまま）                                        |
| `with_last_txn_hashes` | bool      |      | true   | 直近の取引（mempool の取引の後に承認済みを最大 50 件、新しい順）を含める |

#### `get_optimal_fee_per_kb`

推奨の手数料（1 KB あたり）

引数なし。

#### `get_chain_txns_status`

取引の承認数・ブロック

| 引数         | 型        | 必須 | 既定値 | 説明          |
| ------------ | --------- | ---- | ------ | ------------- |
| `txn_hashes` | list[str] | ○    |        | txid のリスト |

#### `get_pubkey_for_address`

アドレスの公開鍵（一度でも支払ったアドレスだけ）

| 引数      | 型  | 必須 | 既定値 | 説明     |
| --------- | --- | ---- | ------ | -------- |
| `address` | str | ○    |        | アドレス |

#### `get_script_pub_key`

出力の scriptPubKey

| 引数         | 型  | 必須 | 既定値 | 説明       |
| ------------ | --- | ---- | ------ | ---------- |
| `tx_hash`    | str | ○    |        | txid       |
| `vout_index` | int | ○    |        | 出力の番号 |

#### `broadcast_tx`

署名済みの取引をブロードキャスト

| 引数            | 型  | 必須 | 既定値 | 説明                    |
| --------------- | --- | ---- | ------ | ----------------------- |
| `signed_tx_hex` | str | ○    |        | 署名済みの取引（16 進） |

### 残高・burn・ディスペンサー

#### `get_normalized_balances`

アドレスの全資産の残高（小数に直した値も）

| 引数        | 型        | 必須 | 既定値 | 説明             |
| ----------- | --------- | ---- | ------ | ---------------- |
| `addresses` | list[str] | ○    |        | アドレスのリスト |

#### `get_escrowed_balances`

注文・ディスペンサーに預けている数量

| 引数        | 型        | 必須 | 既定値 | 説明             |
| ----------- | --------- | ---- | ------ | ---------------- |
| `addresses` | list[str] | ○    |        | アドレスのリスト |

#### `get_burns`

burn の一覧

| 引数      | 型  | 必須 | 既定値 | 説明               |
| --------- | --- | ---- | ------ | ------------------ |
| `address` | str |      |        | アドレスで絞る     |
| `block`   | int |      |        | ブロックで絞る     |
| `offset`  | int |      | 0      | 先頭から飛ばす件数 |
| `limit`   | int |      | 500    | 件数（最大 500）   |

#### `get_dispenses`

ディスペンサーからの払い出しの一覧

| 引数          | 型  | 必須 | 既定値 | 説明                         |
| ------------- | --- | ---- | ------ | ---------------------------- |
| `asset`       | str |      |        | 資産で絞る                   |
| `address`     | str |      |        | 受け取ったアドレスで絞る     |
| `transaction` | str |      |        | ディスペンサーの txid で絞る |
| `offset`      | int |      | 0      | 先頭から飛ばす件数           |
| `limit`       | int |      | 500    | 件数（最大 500）             |

### 資産・統計

#### `get_asset_extended_info`

説明文が .json の URL の資産の拡張情報（無ければ false）

| 引数    | 型  | 必須 | 既定値 | 説明                      |
| ------- | --- | ---- | ------ | ------------------------- |
| `asset` | str | ○    |        | 資産名（longname は不可） |

#### `get_balance_history`

資産の残高の推移（[[ミリ秒, 残高], …]）

| 引数        | 型             | 必須 | 既定値            | 説明             |
| ----------- | -------------- | ---- | ----------------- | ---------------- |
| `asset`     | str            | ○    |                   | 資産名           |
| `addresses` | list[str]      | ○    |                   | アドレスのリスト |
| `normalize` | bool           |      | true              | 小数に直す       |
| `start_ts`  | int（UNIX 秒） |      | end_ts の 30 日前 | 開始             |
| `end_ts`    | int（UNIX 秒） |      | 今                | 終わり           |

#### `get_transaction_stats`

日・種類ごとの取引の件数

| 引数       | 型             | 必須 | 既定値             | 説明   |
| ---------- | -------------- | ---- | ------------------ | ------ |
| `start_ts` | int（UNIX 秒） |      | end_ts の 360 日前 | 開始   |
| `end_ts`   | int（UNIX 秒） |      | 今                 | 終わり |

#### `get_assets_info`

資産の情報（発行者・供給量・説明文など）

| 引数         | 型        | 必須 | 既定値 | 説明                       |
| ------------ | --------- | ---- | ------ | -------------------------- |
| `assetsList` | list[str] | ○    |        | 資産名か longname のリスト |

#### `get_assets_names_and_longnames`

全資産の名前と longname

引数なし。

#### `get_asset_history`

資産の発行・移転・ロックなどの履歴

| 引数      | 型   | 必須 | 既定値 | 説明                      |
| --------- | ---- | ---- | ------ | ------------------------- |
| `asset`   | str  | ○    |        | 資産名（longname は不可） |
| `reverse` | bool |      | false  | 新しい順にする            |

#### `get_owned_assets`

アドレスが所有者の資産

| 引数        | 型        | 必須 | 既定値 | 説明             |
| ----------- | --------- | ---- | ------ | ---------------- |
| `addresses` | list[str] | ○    |        | アドレスのリスト |

### DEX

#### `get_base_quote_asset`

2 つの資産の base・quote

| 引数     | 型  | 必須 | 既定値 | 説明                                           |
| -------- | --- | ---- | ------ | ---------------------------------------------- |
| `asset1` | str | ○    |        | 資産名（順不同。base・quote は優先順で決まる） |
| `asset2` | str | ○    |        | もう一方の資産名                               |

#### `get_trade_history`

約定の履歴（資産を省くと全ペア）

| 引数       | 型             | 必須 | 既定値            | 説明             |
| ---------- | -------------- | ---- | ----------------- | ---------------- |
| `asset1`   | str            |      |                   | 資産名           |
| `asset2`   | str            |      |                   | もう一方の資産名 |
| `start_ts` | int（UNIX 秒） |      | end_ts の 30 日前 | 開始             |
| `end_ts`   | int（UNIX 秒） |      | 今                | 終わり           |
| `limit`    | int            |      | 50                | 件数             |

#### `get_market_price_history`

ペアの 1 時間ごとの OHLC と出来高

| 引数       | 型             | 必須 | 既定値             | 説明                                           |
| ---------- | -------------- | ---- | ------------------ | ---------------------------------------------- |
| `asset1`   | str            | ○    |                    | 資産名（順不同。base・quote は優先順で決まる） |
| `asset2`   | str            | ○    |                    | もう一方の資産名                               |
| `start_ts` | int（UNIX 秒） |      | end_ts の 180 日前 | 開始                                           |
| `end_ts`   | int（UNIX 秒） |      | 今                 | 終わり                                         |
| `as_dict`  | bool           |      | false              | 配列でなく辞書で返す                           |

#### `get_market_trades`

ペアの直近の約定

| 引数        | 型        | 必須 | 既定値 | 説明                                           |
| ----------- | --------- | ---- | ------ | ---------------------------------------------- |
| `asset1`    | str       | ○    |        | 資産名（順不同。base・quote は優先順で決まる） |
| `asset2`    | str       | ○    |        | もう一方の資産名                               |
| `addresses` | list[str] |      |        | アドレスで絞る                                 |
| `limit`     | int       |      | 50     | 件数（最大 100）                               |

#### `get_market_orders`

ペアの開いている注文

| 引数               | 型        | 必須 | 既定値 | 説明                                           |
| ------------------ | --------- | ---- | ------ | ---------------------------------------------- |
| `asset1`           | str       | ○    |        | 資産名（順不同。base・quote は優先順で決まる） |
| `asset2`           | str       | ○    |        | もう一方の資産名                               |
| `addresses`        | list[str] |      |        | アドレスで絞る                                 |
| `min_fee_provided` | float     |      | 0.95   | MONA を払う側の手数料の下限（割合）            |
| `max_fee_required` | float     |      | 0.95   | MONA を受け取る側の手数料の上限（割合）        |

#### `get_order_book_simple`

ペアの板（買い・売り）

| 引数                   | 型    | 必須 | 既定値 | 説明                                           |
| ---------------------- | ----- | ---- | ------ | ---------------------------------------------- |
| `asset1`               | str   | ○    |        | 資産名（順不同。base・quote は優先順で決まる） |
| `asset2`               | str   | ○    |        | もう一方の資産名                               |
| `min_pct_fee_provided` | float |      |        | 手数料の下限（割合）                           |
| `max_pct_fee_required` | float |      |        | 手数料の上限（割合）                           |

#### `get_order_book_buysell`

買う資産・売る資産で見た板

| 引数               | 型    | 必須 | 既定値 | 説明                 |
| ------------------ | ----- | ---- | ------ | -------------------- |
| `buy_asset`        | str   | ○    |        | 買う資産             |
| `sell_asset`       | str   | ○    |        | 売る資産             |
| `pct_fee_provided` | float |      |        | 払う手数料（割合）   |
| `pct_fee_required` | float |      |        | 求める手数料（割合） |

### マーケット（集計）

#### `get_market_price_summary`

ペアの価格の要約（最後の取引の時点の直近の約定の加重平均）

| 引数               | 型  | 必須 | 既定値 | 説明                                           |
| ------------------ | --- | ---- | ------ | ---------------------------------------------- |
| `asset1`           | str | ○    |        | 資産名（順不同。base・quote は優先順で決まる） |
| `asset2`           | str | ○    |        | もう一方の資産名                               |
| `with_last_trades` | int |      | 0      | 直近の約定も返す件数                           |

#### `get_market_cap_history`

時価総額の推移（1 時間ごと）

| 引数       | 型             | 必須 | 既定値            | 説明   |
| ---------- | -------------- | ---- | ----------------- | ------ |
| `start_ts` | int（UNIX 秒） |      | end_ts の 30 日前 | 開始   |
| `end_ts`   | int（UNIX 秒） |      | 今                | 終わり |

#### `get_market_info`

資産の価格・時価総額・24 時間の出来高

| 引数     | 型        | 必須 | 既定値 | 説明           |
| -------- | --------- | ---- | ------ | -------------- |
| `assets` | list[str] | ○    |        | 資産名のリスト |

#### `get_market_info_leaderboard`

時価総額の順位（XMP 建て・MONA 建て）

| 引数    | 型  | 必須 | 既定値 | 説明 |
| ------- | --- | ---- | ------ | ---- |
| `limit` | int |      | 100    | 件数 |

#### `get_asset_pair_market_info`

ペアの 24 時間の価格・出来高・開いている注文の数

| 引数     | 型  | 必須 | 既定値 | 説明                   |
| -------- | --- | ---- | ------ | ---------------------- |
| `asset1` | str |      |        | 資産名（省くと全ペア） |
| `asset2` | str |      |        | もう一方の資産名       |
| `limit`  | int |      | 50     | 件数                   |

#### `get_markets_list`

マーケットの一覧（相手の資産を省くと XMP 建てと XMONA 建て）

| 引数          | 型  | 必須 | 既定値 | 説明                                               |
| ------------- | --- | ---- | ------ | -------------------------------------------------- |
| `quote_asset` | str |      |        | 相手（quote）の資産で絞る（例 XMP・MPYEN・MONANA） |
| `order_by`    | str |      |        | price・progression・supply・market_cap の大きい順  |

#### `get_market_details`

ペアの価格・板・直近の約定

| 引数               | 型    | 必須 | 既定値 | 説明                                           |
| ------------------ | ----- | ---- | ------ | ---------------------------------------------- |
| `asset1`           | str   | ○    |        | 資産名（順不同。base・quote は優先順で決まる） |
| `asset2`           | str   | ○    |        | もう一方の資産名                               |
| `min_fee_provided` | float |      | 0.95   | MONA を払う側の手数料の下限（割合）            |
| `max_fee_required` | float |      | 0.95   | MONA を受け取る側の手数料の上限（割合）        |

### メッセージ

#### `get_last_n_messages`

直近のメッセージ（古い順）

| 引数    | 型  | 必須 | 既定値 | 説明               |
| ------- | --- | ---- | ------ | ------------------ |
| `count` | int |      | 100    | 件数（最大 1,000） |

#### `get_messagefeed_messages_by_index`

message_index（core の event_index）を指定してメッセージを取る

| 引数              | 型        | 必須 | 既定値 | 説明                       |
| ----------------- | --------- | ---- | ------ | -------------------------- |
| `message_indexes` | list[int] | ○    |        | 番号のリスト（最大 1,000） |

#### `get_raw_transactions`

アドレスの取引（v1 の行の形、新しい順）

| 引数       | 型             | 必須 | 既定値 | 説明                                                   |
| ---------- | -------------- | ---- | ------ | ------------------------------------------------------ |
| `address`  | str            | ○    |        | アドレス                                               |
| `start_ts` | int（UNIX 秒） |      | 最初   | 開始                                                   |
| `end_ts`   | int（UNIX 秒） |      | 今     | 終わり（範囲が広すぎるとエラー。MB_RAW_TX_MAX_EVENTS） |
| `limit`    | int            |      | 1000   | 件数                                                   |

### モナカード（monapablock 独自）

#### `get_monacard_info`

モナカードの情報（monapablock 独自）

| 引数     | 型        | 必須 | 既定値 | 説明                                     |
| -------- | --------- | ---- | ------ | ---------------------------------------- |
| `assets` | list[str] | ○    |        | 資産名か longname のリスト（最大 1,000） |

#### `get_monacards`

モナカードの一覧、新しい順（monapablock 独自）

| 引数      | 型  | 必須 | 既定値 | 説明                                     |
| --------- | --- | ---- | ------ | ---------------------------------------- |
| `keyword` | str |      |        | 資産名・名前・説明・タグ・作者の部分一致 |
| `tag`     | str |      |        | タグの完全一致                           |
| `owner`   | str |      |        | 作者の完全一致                           |
| `limit`   | int |      | 100    | 件数（1〜1,000）                         |
| `offset`  | int |      | 0      | 先頭から飛ばす件数                       |

### 廃止したメソッド

次の 15 メソッドは counterblock にありましたが、monapablock では呼ぶと `Server error`（`… is not available in monapablock (removed); see MIGRATION.md`）を返します。

`convert_armory_signedtx_to_raw_hex`、`create_armory_utx`、`create_support_case`、`get_preferences`、`store_preferences`、`get_latest_wallet_messages`、`get_wallet_stats`、`get_users_pairs`、`get_reflected_host_info`、`get_vennd_machine`、`get_bets`、`get_user_bets`、`get_feed`、`get_feeds_by_source`、`parse_base64_feed`

<!-- rpc-methods:end -->

## 3. 状態 JSON（`GET /api`）

counterblock の `GET /_api` と同じキーです。

| キー                                                          | 内容                                                     |
| ------------------------------------------------------------- | -------------------------------------------------------- |
| `counterparty-server`                                         | core が直前の確認に答えたか（`OK`／`NOT OK`）            |
| `counterparty-server_ver`                                     | core の版                                                |
| `counterparty-server_last_block`                              | core の `/v2/blocks/last`                                |
| `counterparty-server_last_message_index`                      | core の最後の event_index                                |
| `counterparty-server_caught_up`                               | core が追いついているか                                  |
| `counterblock`・`counterblock_ver`                            | `OK`・`monapablock <版>`                                 |
| `counterblock_last_message_index`                             | monapablock が取り込んだ最後の event_index               |
| `counterblock_caught_up`                                      | monapablock が追いついているか                           |
| `counterblock_cur_block`・`counterblock_last_processed_block` | 取り込んだ最後のブロック（`block_hash`・`block_index`）  |
| `*_check_elapsed`                                             | 確認にかかった秒                                         |
| `v9_guard`                                                    | v9 との照合の状態（`MB_V9_URL` を設定したときだけ。1-4） |
| `monacoin_peers`                                              | Monacoin Core の接続数（分かるときだけ。1-5）            |

HTTP は正常なら 200、core に届かなければ 500（`ERROR` キー付き）、追いついていなければ 510・511（counterblock と同じ）。v9 との照合で止めているときは 503（`ERROR` は `v9_reference_<status>`。1-4）。

`GET /healthz` は正常なら `Healthy`（200）、次のどれかなら `Unhealthy`（503）。理由は `x-monapablock-unhealthy` ヘッダーに入ります。

| 理由            | 内容                                                                                          |
| --------------- | --------------------------------------------------------------------------------------------- |
| `not_caught_up` | `index` か core が追いついていない                                                            |
| `no_peers`      | Monacoin Core の接続数が `MB_MIN_PEERS` より少ない（1-5）                                     |
| `stale_tip`     | 最後のブロックの時刻が `MB_TIP_MAX_AGE_MIN`（mainnet の既定 60 分、ほかは 0＝見ない）より古い |
| `behind_v9`     | v9 より遅れていて台帳の API を止めている（1-4 の `behind`）                                   |

## 4. API v2 の proxy（`/v2/*`）

counterparty-core の API v2 をそのまま転送します（`MB_V2_PROXY`）。core の API の説明は core のドキュメントを見てください。

- GET・HEAD はすべて、POST は `MB_V2_POST_PATHS`（既定 `/v2/bitcoin/transactions`・`/v2/bitcoin/transactions/decode`）だけ。それ以外の POST は 405。
- GET の応答は次のブロックまでキャッシュします（ワーカーごと `MB_V2_CACHE_MB`、1 件 512 KB まで）。`mempool`・`compose` を含むパス、`/v2/bitcoin/*`、`show_unconfirmed=true` はキャッシュしません。応答ヘッダー `x-monapablock-cache: HIT|MISS`。
- core に届かなければ 502 `{"error":"counterparty-core is unreachable"}`。

## 5. Esplora 形式（`/esplora/*`）

counterparty-core の `--electrs-url http://<host>:<port>/esplora` に指定でき、ウォレットからも使えます。アドレスの索引（`addrindex`）と Monacoin Core から作ります。必要なものだけを実装しています。

| パス                                         | 内容                                                                                         |
| -------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `/esplora/address/<a>/utxo`                  | UTXO の全件。承認済みを古い順、その後に未承認（mempool）の出力。mempool で使われた出力は除く |
| `/esplora/address/<a>/txs`                   | 未承認（mempool）の取引を最大 50 件、その後に承認済みの取引の新しい順、最初の 25 件          |
| `/esplora/address/<a>/txs/chain`             | 承認済みの取引の新しい順、最初の 25 件                                                       |
| `/esplora/address/<a>/txs/chain/<last_txid>` | `<last_txid>` の次の 25 件                                                                   |

- `/utxo` の各要素: `{txid, vout, value, status: {confirmed, block_height, block_hash, block_time}}`。未承認は `status: {"confirmed": false}` だけ。mempool は `addrindex` が先端にいる間 `MB_ADDR_MEMPOOL_MS`（既定 1 秒）ごとに写すので、送金から反映まで最大 1 秒ほどかかります（`MB_ADDR_MEMPOOL=false` で承認済みだけ）。
- `/txs` の各要素は Esplora と同じ形（`vin` に `prevout`、`vout` に `scriptpubkey_*`、`status`）。アドレスごとに直近 `MB_ADDR_HISTORY`（既定 50）件までしか持たないので、それより古い取引は出ません。未承認の取引は `/txs` の先頭に `status: {"confirmed": false}` で出します（そのアドレスが受け取った取引・使った取引、mempool に写した新しい順。Esplora と同じく `/txs/chain` には出しません）。
- 応答は次のブロックまで、または**そのアドレスの** mempool の取引が変わるまでキャッシュします（ほかのアドレスの mempool の変化では消えません）。
- 誤ったアドレス・txid は 400（本文はテキスト）。索引が無いときは 503、Monacoin Core に届かなければ 502。

## 6. IPFS（`/ipfs/`）と縮小画像（`/thumb/`）

どちらも `MB_IPFS=true` と kubo（`MB_IPFS_API_URL`）が要ります。

### `/ipfs/<cid>[/<path>]`（`MB_IPFS_PROXY`）

- チェーン上に出てきた CID（モナカードの画像、`ipfs://` の拡張情報）だけを、このノードの kubo から返します（取りに行かない）。それ以外は 404。
- 上限 `MB_IPFS_PROXY_MAX_MB`（既定 10 MB）。`Content-Type` は中身の先頭から判定。`Cache-Control: public, max-age=31536000, immutable`、ETag、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: … sandbox`。
- 既定では他サイトからの読み込みを 403 にします（`MB_IPFS_PROXY_CROSS_SITE`）。

### `/thumb/<cid>.webp`（`MB_THUMBS`）

- モナカードの画像の縮小版（WebP、枠 `MB_THUMB_WIDTH`×高さ 10/7、`MB_THUMB_MAX_KB` 以下）。GIF は最初の 1 枚。
- まだ作っていなければ 404（`Cache-Control: no-store`）。あれば `public, max-age=2592000`、ETag。
- 既定で他サイトからも使えます（CORS `*`）。

### モナカードの戻り値と 1.0 のカード

`get_monacard_info`・`get_monacards` のカードは `{asset, asset_longname, name, owner, desc, tag, cid, ver, block_index, source, pin_status}` です。

- `source`: `"chain"`（チェーン上の説明文）か `"v1"`（1.0 のカード）。
- 1.0 のカードは card.mona.jp だけに登録され、チェーンには無いものです（2021 年に新規の受付を終了）。monapablock はその写し（`share/monacard-v1.json`）を持ち、**チェーン上で一度もカードになっていない資産に限って** `ver: "1"`・`source: "v1"`・`block_index: null` で返します（`MB_MONACARD_V1=false` で返さない）。資産の説明文を 2.0 形式に変えれば、それ以降はチェーンの内容を返します。
- `get_monacards` では 1.0 のカードをチェーン上のカードの後ろ（登録の新しい順）に並べます。
- 1.0 のカードの画像は card.mona.jp が付けた CID をそのまま使い、`/ipfs/`・`/thumb/`・ピン留めの対象に含めます。

### 1.0 から 2.0 への移行

資産の所有者が、数量 0 の発行で説明文を次の形に変えます（ロックされた資産でもできます）。画像は 1.0 の CID を使うので、アップロードし直す必要はありません。Web UI の資産の画面に、この説明文を組み立てて表示します。

```json
{
  "monacard": {
    "name": "…",
    "owner": "…",
    "desc": "…",
    "tag": "…",
    "cid": "<1.0 の CID>",
    "ver": "2"
  }
}
```

## 7. モナカードの画像のアップロード（`POST /api/upload_image`）

card.mona.jp の `upload_image` と同じ使い方です（`MB_MONACARD_UPLOAD=true`、`MB_IPFS` が必要）。

- 要求: `multipart/form-data` の `image` という欄に画像のファイル。
- 画像: PNG・JPEG・GIF、10 MB 未満、560×800・840×1200・1260×1800 のどれか（モナカード 2.0 の仕様）。
- 成功: HTTP 200 `{"success":{"cid":"<CID>"}}`。CID は card.mona.jp と同じ作り方（CIDv1、sha3-256、raw leaves、256 KiB ごと。256 KiB 以下は `bafkr…`、それより大きいと `bafyb…`）。
- 失敗: HTTP 4xx・5xx と `{"error":{"message":"<英語> <日本語>"}}`。ウォレットはこの文をそのまま利用者に見せられます。

| HTTP | 場合                                                         |
| ---- | ------------------------------------------------------------ |
| 400  | `multipart/form-data` でない、`image` が無い・空             |
| 405  | GET などの POST 以外                                         |
| 413  | 10 MB 以上                                                   |
| 415  | PNG・JPEG・GIF でない                                        |
| 422  | 大きさ（幅×高さ）が仕様の 3 種類でない                       |
| 429  | IP ごとの回数（`MB_UPLOAD_RATE_LIMIT`、1 時間）を超えた      |
| 502  | このサーバーの IPFS ノード（kubo）が答えない・保存できない   |
| 503  | 全体の回数（`MB_UPLOAD_TOTAL_PER_HOUR`）を超えた、混んでいる |

**ピン留めはしません**。アップロードは kubo に追加するだけで、その CID を使うカードがチェーンに載ってから `index` がピン留めします（5 分ごと）。使われなかった画像は、kubo のガベージコレクションが有効なら消えます。ウォレットは「アップロード → 発行の取引」の順に行い、アップロードが失敗したら取引を出さないでください。

## 8. Web UI（`/ui/`）

鍵を扱わない確認用の静的サイトです。`/ui/config.json` に UI が使う設定（network・version・rpc_path・v2・ipfs_gateway・thumb_base・quote_assets・browse・market_quotes）を返します。別の静的サーバーに置いて流用するときは `ui/README.md` を見てください。
