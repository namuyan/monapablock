# monapablock

Monaparty（counterparty-core v11 ベース）向けの集計サービスです。counterblock の後継として、次のものを 1 つの入口で提供します。

- **counterblock 互換の JSON-RPC API**（`/api`・`/api/`）: マーケット・価格・時価総額・残高の履歴・取引の統計・拡張資産情報など、core の API v2 に無い集計と、counterblock のメソッド名のままで呼べる互換メソッド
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
- Monacoin Core の RPC（`addrindex` と Esplora・UTXO 系に必要。`txindex=1`）
- （任意）IPFS（kubo）の API

## 使い方

```sh
npm ci
npm run check            # 型検査・lint・テスト
node src/cli.ts config   # 設定の確認
node src/cli.ts index            # core から取り込む（Ctrl+C で止める。続きから再開）
node src/cli.ts status           # 取り込んだ高さ
node src/cli.ts reindex [高さ]   # その高さより上を消す（省略で全部）。続きは index で作り直す
node src/cli.ts addrindex        # Monacoin Core からアドレスの索引（UTXO など）を作る。index と並べて動かす
node src/cli.ts serve            # API（JSON-RPC・/v2 の proxy・Esplora）。index・addrindex と並べて動かす
```

### アドレスの索引（addrindex、indexd の代わり）

`addrindex` は Monacoin Core（`MB_BACKEND_RPC_URL`）から genesis 以降の全ブロックを読み、`MB_DATA_DIR/addrindex.db` に次の 3 つだけを持ちます。

- UTXO（スクリプトごと。OP_RETURN は除く）
- アドレスごとの直近の取引（`MB_ADDR_HISTORY` 件。全履歴は持たない）
- アドレスごとの公開鍵 1 つ（P2PKH・P2WPKH の支払い入力、P2PK の出力から。core の `search_pubkey`・`get_pubkey_for_address` 用）

使った出力は直近 `MB_ADDR_UNDO_BLOCKS`（既定 1,000）ブロック分を残し、再編成（reorg）のときは 1 ブロックずつ戻します。それより深い再編成では止まるので、`addrindex.db` を消して作り直してください。未承認の取引は扱いません。

`get_chain_address_info`・`get_pubkey_for_address` と `/esplora/*` はこの索引を使います。`/esplora/address/<a>/txs` の取引の中身は Monacoin Core の `getrawtransaction` で取るので、Monacoin Core に `txindex=1` が要ります。

Docker: `docker build -t monapablock .` → `docker run -v <dir>:/data -e MB_CORE_URL=... monapablock index`（`serve` も同じイメージ）。

開発とテストは Linux・Windows で動きます（CI は Ubuntu の Node 22・24 と Windows の Node 24）。Windows では Node 24 を使ってください（Node 22 では better-sqlite3 の配布済みバイナリが無く、Visual Studio でのビルドが要ります）。運用は Linux（Docker）を想定しています。

`serve` は DB を読み取り専用で開くので、`index` と同時に動かします。`index` が先端に追いつくまで（手元の最後のブロックが Monacoin Core の高さ −1 より前の間）、JSON-RPC は counterblock と同じく HTTP 525 を返します。

### 提供するもの（M2 時点）

| パス                                                           | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api`・`/api/`                                           | counterblock 互換の JSON-RPC。実装済み: `is_ready`、`get_chain_block_height`、`get_chain_address_info`、`get_chain_txns_status`、`get_pubkey_for_address`、`get_script_pub_key`、`get_optimal_fee_per_kb`、`broadcast_tx`、`get_normalized_balances`、`get_escrowed_balances`、`get_burns`、`get_dispenses`、`proxy_to_counterpartyd`（既定で無効）、DEX・市場の 14 メソッド（`get_base_quote_asset`・`get_trade_history`・`get_market_price_history`・`get_market_trades`・`get_market_orders`・`get_order_book_simple`・`get_order_book_buysell`・`get_markets_list`・`get_market_details`・`get_market_price_summary`・`get_market_info`・`get_market_info_leaderboard`・`get_asset_pair_market_info`・`get_market_cap_history`）、資産・統計の 6 メソッド（`get_balance_history`・`get_transaction_stats`・`get_assets_info`・`get_assets_names_and_longnames`・`get_asset_history`・`get_owned_assets`）、メッセージ系の 3 メソッド（`get_last_n_messages`・`get_messagefeed_messages_by_index`・`get_raw_transactions`。message_index は v11 の event_index）。`get_asset_extended_info`（`index` が説明文の .json URL を 1 時間ごとに取得。v9 と同じく状態は needfetch → valid／invalid／error）。counterblock で廃止した 15 メソッドはエラー |
| `GET /api`・`/api/`                                            | counterblock と同じキーの状態 JSON（200・500・510・511）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `GET /healthz`                                                 | `Healthy`（200）／`Unhealthy`（503）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `/v2/*`                                                        | core の API v2 へそのまま転送（GET。POST は `MB_V2_POST_PATHS` だけ）。IP ごとのレート制限と、新しいブロックまでの GET のキャッシュ（mempool・compose・`/v2/bitcoin/*` は除く。`x-monapablock-cache: HIT/MISS`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `GET /esplora/address/<a>/utxo`・`/txs`・`/txs/chain[/<txid>]` | Esplora 形式（アドレスの索引と Monacoin Core から作る。core の `--electrs-url` に `http://<host>:<port>/esplora` を指定できる）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

counterblock（v9）との比較: `ADDR=<アドレス> node scripts/compare-cb.ts`（既定は公開 counterblock と `http://127.0.0.1:4100/api/`。公開 counterblock は 20 回/分なので 3.1 秒おきに問い合わせ、全ケースで数分かかる）。結果は `compare-out/`（両方の応答と `report.txt`）。`--reuse` で保存した外部の応答を使い回し、`--only get_markets_list,...` で絞り、`--pairs XMP/MONA,FOO/XMP` でペアを足す。設計上の違い（extended_*、24h・7d の窓など）は既定で比べない（`--strict` で比べる）。オプションはスクリプトの先頭に一覧。

負荷の測定: `ADDR=<アドレス> bash scripts/bench.sh http://127.0.0.1:4100`（autocannon を npx で使う。`MB_RATE_LIMIT=0` か同じホストから測る）。core まで届く数字を測るときは `serve` を `MB_V2_CACHE_MB=0` で起動します（スクリプトが最初に `/v2` のキャッシュの有無を表示）。

実測の目安（mainnet、20 接続、2 ワーカー）: キャッシュに当たる JSON-RPC・`/v2`・Esplora は毎秒 5,000〜95,000 件。キャッシュなしの `/v2/addresses/<a>/balances` は毎秒約 980 件・平均 20 ms で、core（waitress 10 スレッド）が上限です。`MB_CORE_CONCURRENCY`（既定 8）を上げても core は速くならないので、既定のままで構いません。

#### レート制限とリバースプロキシ

レート制限は接続元の IP で数えます。Caddy などの後ろでは **`MB_TRUST_PROXY=true`** にしてください（`X-Forwarded-For` の IP で数える）。これを忘れると全員が `127.0.0.1` に見え、`MB_RATE_LIMIT_EXEMPT` で制限されません。回数はワーカーごとに `MB_RATE_LIMIT ÷ MB_WORKERS` で数えます（接続は各ワーカーに順に振られるので、合計がほぼ `MB_RATE_LIMIT` になる）。

counterblock の公開サーバは `/_api` で受けていました。同じ URL を残すなら Caddy で書き換えます:

```
example.com {
	rewrite /_api /api/
	rewrite /_api/ /api/
	reverse_proxy 127.0.0.1:4100
}
```

#### ワーカー数

ワーカー数は起動時に固定です（負荷に応じて増減する仕組みは入れていません）。重い処理の多くは core 側で、monapablock は待つだけなので、2 ワーカーで `/v2` の proxy を毎秒約 2,000 件捌けました（開発環境、応答の速い偽の core で測定）。CPU の空きに合わせて 2〜4 で十分で、増やすほどメモリ（1 つ 100〜250 MB）とワーカーごとのキャッシュが増えます。core への同時リクエストとレート制限は全ワーカーの合計で指定します。

core 自体を reparse・rollback したとき（ブロックのハッシュは同じで event_index が振り直される）は、`index` の起動時に検出して止まります。表示される高さで `reindex` してください。

DEX の約定（`trades` 表、スキーマ 2）は取り込み時に作ります。時価総額の履歴（`marketcap_history`、スキーマ 3）は `index` が先端に追いついたときに約定から作ります（作り直しは不要）。counterblock が 10・30 分ごとに壁時計で計算していた市場の集計は、ブロックごとに先端のブロック時刻を「今」として計算します。スキーマ 2 より前に取り込んだ DB では、それまでのブロックの約定がありません（`index` の起動時に警告）。`reindex` してから `index` で作り直してください。

資産の所有者（`asset_owners`、スキーマ 4）は、スキーマ 4 に上げるときに発行の履歴から作ります。`get_balance_history` の正規化した残高は counterblock と同じく credit・debit ごとに浮動小数で足したもの（スキーマ 4 の列）で、スキーマ 4 より前に取り込んだ行は `new_balance` を正規化した値で代わりに返します。counterblock と同じ値にするには `reindex` してから `index` で作り直してください。スキーマ 5 では、非代替（NFT）の資産の `asset_longname` を counterblock と同じく null にします（アセットグループの名前は持たない）。

## 設定（環境変数）

| 変数                          | 既定値                                                     | 内容                                                                                                                                                                                               |
| ----------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MB_NETWORK`                  | `mainnet`                                                  | `mainnet`・`testnet4`・`regtest`                                                                                                                                                                   |
| `MB_DATA_DIR`                 | `~/.monapablock/<network>`                                 | DB の置き場（`~` は家のディレクトリに展開。network ごとに分ける）                                                                                                                                  |
| `MB_CORE_URL`                 | `http://127.0.0.1:5030`（testnet4 15030、regtest 24000）   | counterparty-core（v11、Monaparty 版）の API v2。起動時に繋がらなければ繋がるまで待つ                                                                                                              |
| `MB_CORE_ZMQ_URL`             | なし                                                       | core の ZMQ（新ブロックの合図だけに使う）                                                                                                                                                          |
| `MB_POLL_INTERVAL_MS`         | `3000`                                                     | ZMQ が無いときのポーリング間隔                                                                                                                                                                     |
| `MB_HOST`・`MB_PORT`          | `127.0.0.1`・4100（testnet4 14100、regtest 24200）         | 待ち受け（4100・14100 は v9 の counterblock と同じ番号。並べて動かすときは変える）                                                                                                                 |
| `MB_WORKERS`                  | `2`                                                        | API のワーカー数（プロセス）。1 つ約 100 MB、負荷とキャッシュで 250 MB 前後まで増える。下の「ワーカー数」                                                                                          |
| `MB_TRUST_PROXY`              | `false`                                                    | リバースプロキシ（Caddy など）の `X-Forwarded-For` を信用する                                                                                                                                      |
| `MB_RPC_PATHS`                | `/api,/api/`                                               | JSON-RPC と状態 JSON を受けるパス                                                                                                                                                                  |
| `MB_CORS_ALLOW_ORIGIN`        | `*`                                                        | CORS                                                                                                                                                                                               |
| `MB_QUOTE_ASSETS`             | `MONA,XMONA,XMP,SPACEMONA,CHAOSMONA,MPYEN,MONANA`          | ペアの相手（quote）の優先順                                                                                                                                                                        |
| `MB_MARKET_LIST_QUOTE_ASSETS` | `XMP,XMONA,MONA`                                           | マーケット一覧の並び                                                                                                                                                                               |
| `MB_CORE_RPC_URL`             | なし（無効）                                               | core の API v1（`--enable-api-v1` のときの `--rpc-port`）。`proxy_to_counterpartyd` だけが使う。認証は `http://user:pass@host:port`                                                                |
| `MB_CORE_CONCURRENCY`         | `8`                                                        | 全ワーカー合計の core への同時リクエストの上限（各ワーカーは割った値。core の waitress は既定 10 スレッド）                                                                                        |
| `MB_RATE_LIMIT`               | `30`                                                       | `/v2/*`・`/esplora/*` の IP ごとの回数（0 で無効）。counterblock 互換の JSON-RPC には掛けない                                                                                                      |
| `MB_RATE_WINDOW_MS`           | `30000`                                                    | 上の回数を数える時間（ミリ秒）                                                                                                                                                                     |
| `MB_RATE_LIMIT_EXEMPT`        | `127.0.0.1,::1,::ffff:127.0.0.1`                           | レート制限しない IP（同じホストの core が Esplora を呼ぶため）                                                                                                                                     |
| `MB_V2_CACHE_MB`              | `64`                                                       | ワーカーごとの `/v2` 応答キャッシュの上限（MB、0 で無効。1 件 512 KB まで）                                                                                                                        |
| `MB_UPSTREAM_TIMEOUT_MS`      | `30000`                                                    | core・Monacoin Core への時間切れ                                                                                                                                                                   |
| `MB_CACHE_ENTRIES`            | `5000`                                                     | ワーカーごとの応答キャッシュ（新しいブロックで空にする）                                                                                                                                           |
| `MB_V2_PROXY`                 | `true`                                                     | `/v2/*` を core へ転送する                                                                                                                                                                         |
| `MB_V2_POST_PATHS`            | `/v2/bitcoin/transactions,/v2/bitcoin/transactions/decode` | `/v2` の proxy で POST を許すパス                                                                                                                                                                  |
| `MB_BODY_LIMIT`               | `1048576`                                                  | リクエスト本文の上限（バイト）                                                                                                                                                                     |
| `MB_BACKEND_RPC_URL`          | なし                                                       | Monacoin Core の RPC（`http://user:pass@host:port`）。`addrindex` に必須。Esplora の取引・入力（prevout）の取得にも使う（無ければ core の `/v2/bitcoin/transactions` 経由）                        |
| `MB_ADDR_UNDO_BLOCKS`         | `1000`                                                     | `addrindex` が再編成に備えて残すブロック数                                                                                                                                                         |
| `MB_ADDR_HISTORY`             | `50`                                                       | アドレスごとに残す直近の取引の数（Esplora の `/txs` は 25 件ずつ）                                                                                                                                 |
| `MB_ADDR_BATCH`               | `50`                                                       | `addrindex` が 1 回の JSON-RPC バッチで取るブロック数                                                                                                                                              |
| `MB_ADDR_CACHE_MB`            | `128`                                                      | `addrindex` の SQLite のページキャッシュ（MB）                                                                                                                                                     |
| `MB_IPFS_API_URL`             | なし                                                       | IPFS（kubo）の API（`ipfs://` の拡張情報の取得に使う）                                                                                                                                             |
| `MB_EXTINFO_FETCH`            | `true`                                                     | `index` が資産の拡張情報（説明文が .json の URL の資産）を 1 時間ごとに取得する。取得先は公開の http(s) だけ（私的・ループバック・リンクローカル等のアドレスは拒否）、ipfs:// は `MB_IPFS_API_URL` |
| `MB_LOG_LEVEL`                | `info`                                                     | ログの詳しさ                                                                                                                                                                                       |

## ライセンス

MIT
