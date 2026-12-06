# monapablock

Monaparty（counterparty-core v11 ベース）向けの集計サービスです。counterblock の後継として、次のものを 1 つの入口で提供します。

- **counterblock 互換の JSON-RPC API**（`/`・`/api/`・`/_api`）: マーケット・価格・時価総額・残高の履歴・取引の統計・拡張資産情報など、core の API v2 に無い集計と、counterblock のメソッド名のままで呼べる互換メソッド
- **core の API v2 への proxy**（`/v2/*`）
- **Esplora 形式の UTXO・履歴**（`/esplora/*`）: core の `--electrs-url` からも参照できる
- **確認用の Web UI**（`/ui/`）: 鍵の操作はしません

> 開発中です（v0.0.0）。API と DB の形は変わります。

## English summary

monapablock indexes Monaparty events from counterparty-core v11 (API v2) into SQLite and serves
a counterblock-compatible JSON-RPC API (market data, price and market-cap history, balance history,
transaction stats, extended asset info), a reverse proxy to API v2, an Esplora-style UTXO endpoint and
a small read-only web UI. Work in progress.

## 必要なもの

- Node.js 22.18 以上（推奨 24 LTS）。TypeScript をビルドせずに実行します（型の除去は Node が行う）
- counterparty-core v11（Monaparty 版）の API v2
- （任意）indexd・Monacoin Core の RPC・IPFS（kubo）の API

## 使い方

```sh
npm ci
npm run check            # 型検査・lint・テスト
node src/cli.ts config   # 設定の確認
node src/cli.ts index            # core から取り込む（Ctrl+C で止める。続きから再開）
node src/cli.ts status           # 取り込んだ高さ
node src/cli.ts reindex [高さ]   # その高さより上を消す（省略で全部）。続きは index で作り直す
node src/cli.ts serve            # API（JSON-RPC・/v2 の proxy・Esplora）。index と並べて動かす
```

Docker: `docker build -t monapablock .` → `docker run -v <dir>:/data -e MB_CORE_URL=... monapablock index`（`serve` も同じイメージ）。

開発とテストは Linux・Windows で動きます（CI は Ubuntu の Node 22・24 と Windows の Node 24）。Windows では Node 24 を使ってください（Node 22 では better-sqlite3 の配布済みバイナリが無く、Visual Studio でのビルドが要ります）。運用は Linux（Docker）を想定しています。

`serve` は DB を読み取り専用で開くので、`index` と同時に動かします。`index` が先端に追いつくまで（手元の最後のブロックが Monacoin Core の高さ −1 より前の間）、JSON-RPC は counterblock と同じく HTTP 525 を返します。

### 提供するもの（M2 時点）

| パス                                                           | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /`・`/api/`・`/_api`                                     | counterblock 互換の JSON-RPC。実装済み: `is_ready`、`get_chain_block_height`、`get_chain_address_info`、`get_chain_txns_status`、`get_pubkey_for_address`、`get_script_pub_key`、`get_optimal_fee_per_kb`、`broadcast_tx`、`get_normalized_balances`、`get_escrowed_balances`、`get_burns`、`get_dispenses`、`proxy_to_counterpartyd`（既定で無効）。集計系は今後（M3〜M5、呼ぶと「未実装」のエラー）。counterblock で廃止した 15 メソッドはエラー |
| `GET /`・`/api/`                                               | counterblock と同じキーの状態 JSON（200・500・510・511）                                                                                                                                                                                                                                                                                                                                                                                           |
| `GET /healthz`                                                 | `Healthy`（200）／`Unhealthy`（503）                                                                                                                                                                                                                                                                                                                                                                                                               |
| `/v2/*`                                                        | core の API v2 へそのまま転送（GET。POST は `MB_V2_POST_PATHS` だけ）                                                                                                                                                                                                                                                                                                                                                                              |
| `GET /esplora/address/<a>/utxo`・`/txs`・`/txs/chain[/<txid>]` | Esplora 形式（indexd と Monacoin Core から作る。core の `--electrs-url` に `http://<host>:<port>/esplora` を指定できる）                                                                                                                                                                                                                                                                                                                           |

負荷の測定: `ADDR=<アドレス> bash scripts/bench.sh http://127.0.0.1:4100`（autocannon を npx で使う）。

core 自体を reparse・rollback したとき（ブロックのハッシュは同じで event_index が振り直される）は、`index` の起動時に検出して止まります。表示される高さで `reindex` してください。

## 設定（環境変数）

| 変数                          | 既定値                                                     | 内容                                                                                                                                          |
| ----------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `MB_NETWORK`                  | `mainnet`                                                  | `mainnet`・`testnet4`・`regtest`                                                                                                              |
| `MB_DATA_DIR`                 | `~/.monapablock/<network>`                                 | DB の置き場（`~` は家のディレクトリに展開。network ごとに分ける）                                                                             |
| `MB_CORE_URL`                 | `http://127.0.0.1:5030`（testnet4 15030、regtest 24000）   | counterparty-core（v11、Monaparty 版）の API v2。起動時に繋がらなければ繋がるまで待つ                                                         |
| `MB_CORE_ZMQ_URL`             | なし                                                       | core の ZMQ（新ブロックの合図だけに使う）                                                                                                     |
| `MB_POLL_INTERVAL_MS`         | `3000`                                                     | ZMQ が無いときのポーリング間隔                                                                                                                |
| `MB_HOST`・`MB_PORT`          | `127.0.0.1`・4100（testnet4 14100、regtest 24200）         | 待ち受け（4100・14100 は v9 の counterblock と同じ番号。並べて動かすときは変える）                                                            |
| `MB_WORKERS`                  | `1`                                                        | API のワーカー数                                                                                                                              |
| `MB_TRUST_PROXY`              | `false`                                                    | リバースプロキシ（Caddy など）の `X-Forwarded-For` を信用する                                                                                 |
| `MB_RPC_PATHS`                | `/,/api/,/_api,/_api/`                                     | JSON-RPC を受けるパス                                                                                                                         |
| `MB_CORS_ALLOW_ORIGIN`        | `*`                                                        | CORS                                                                                                                                          |
| `MB_QUOTE_ASSETS`             | `MONA,XMONA,XMP,SPACEMONA,CHAOSMONA,MPYEN,MONANA`          | ペアの相手（quote）の優先順                                                                                                                   |
| `MB_MARKET_LIST_QUOTE_ASSETS` | `XMP,XMONA,MONA`                                           | マーケット一覧の並び                                                                                                                          |
| `MB_CORE_RPC_URL`             | なし（無効）                                               | core の API v1（`--enable-api-v1` のときの `--rpc-port`）。`proxy_to_counterpartyd` だけが使う。認証は `http://user:pass@host:port`           |
| `MB_CORE_CONCURRENCY`         | `8`                                                        | ワーカーごとの core への同時リクエストの上限（core の waitress は既定 10 スレッド）                                                           |
| `MB_UPSTREAM_TIMEOUT_MS`      | `30000`                                                    | core・indexd・Monacoin Core への時間切れ                                                                                                      |
| `MB_CACHE_ENTRIES`            | `5000`                                                     | ワーカーごとの応答キャッシュ（新しいブロックで空にする）                                                                                      |
| `MB_V2_PROXY`                 | `true`                                                     | `/v2/*` を core へ転送する                                                                                                                    |
| `MB_V2_POST_PATHS`            | `/v2/bitcoin/transactions,/v2/bitcoin/transactions/decode` | `/v2` の proxy で POST を許すパス                                                                                                             |
| `MB_BODY_LIMIT`               | `1048576`                                                  | リクエスト本文の上限（バイト）                                                                                                                |
| `MB_INDEXD_URL`               | なし                                                       | UTXO の取得元（Esplora アダプタ）                                                                                                             |
| `MB_BACKEND_RPC_URL`          | なし                                                       | Monacoin Core の RPC（`http://user:pass@host:port`）。Esplora の入力（prevout）の取得に使う。無ければ core の `/v2/bitcoin/transactions` 経由 |
| `MB_IPFS_API_URL`             | なし                                                       | IPFS（kubo）の API                                                                                                                            |
| `MB_LOG_LEVEL`                | `info`                                                     | ログの詳しさ                                                                                                                                  |

## ライセンス

MIT
