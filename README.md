# monapablock

Monaparty（counterparty-core v11 ベース）向けの集計サービスです。counterblock の後継として、次のものを 1 つの入口で提供します。

- **counterblock 互換の JSON-RPC API**（`/api`・`/api/`）: マーケット・価格・時価総額・残高の履歴・取引の統計・拡張資産情報など、core の API v2 に無い集計と、counterblock のメソッド名のままで呼べる互換メソッド
- **core の API v2 への proxy**（`/v2/*`）
- **Esplora 形式の UTXO・履歴**（`/esplora/*`）: core の `--electrs-url` からも参照できる
- **確認用の Web UI**（`/ui/`）: 鍵の操作はしません

## English summary

monapablock indexes Monaparty events from counterparty-core v11 (API v2) into SQLite and serves
a counterblock-compatible JSON-RPC API (market data, price and market-cap history, balance history,
transaction stats, extended asset info), a reverse proxy to API v2, an Esplora-style UTXO endpoint and
a small read-only web UI. Documents (Japanese): docs/API.md, docs/MIGRATION.md, docs/DEPLOY.md.

## ドキュメント

- [docs/API.md](docs/API.md): API の仕様（JSON-RPC の全メソッドと引数、`/v2`・Esplora・IPFS・UI）
- [docs/MIGRATION.md](docs/MIGRATION.md): counterblock（v9）からの移行と違い
- [docs/DEPLOY.md](docs/DEPLOY.md): 設置と運用（Docker Compose、Caddy・cloudflared、IPFS、DB の作り直し）
- [docs/SPAMTEST.md](docs/SPAMTEST.md): counterblock との負荷試験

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
node src/cli.ts reindex [高さ]   # その高さより上を消す（省略で全部）。消す前に確認する（端末でなければ --yes が必要）。続きは index で作り直す
node src/cli.ts addrindex        # Monacoin Core からアドレスの索引（UTXO など）を作る。index と並べて動かす
node src/cli.ts serve            # API（JSON-RPC・/v2 の proxy・Esplora）。index・addrindex と並べて動かす
```

### アドレスの索引（addrindex、indexd の代わり）

`addrindex` は Monacoin Core（`MB_BACKEND_RPC_URL`）から genesis 以降の全ブロックを読み、`MB_DATA_DIR/addrindex.db` に次の 3 つだけを持ちます。

- UTXO（スクリプトごと。OP_RETURN は除く）
- アドレスごとの直近の取引（`MB_ADDR_HISTORY` 件。全履歴は持たない）
- アドレスごとの公開鍵 1 つ（P2PKH・P2WPKH の支払い入力、P2PK の出力から。core の `search_pubkey`・`get_pubkey_for_address` 用）

使った出力は直近 `MB_ADDR_UNDO_BLOCKS`（既定 1,000）ブロック分を残し、再編成（reorg）のときは 1 ブロックずつ戻します。それより深い再編成では止まるので、`addrindex.db` を消して作り直してください。未承認の取引は、先端に追いついている間だけ mempool を写して Esplora の `/utxo`・`/txs` と `get_chain_address_info` に出します（`MB_ADDR_MEMPOOL`）。

`get_chain_address_info`・`get_pubkey_for_address` と `/esplora/*` はこの索引を使います。`/esplora/address/<a>/txs` の取引の中身は Monacoin Core の `getrawtransaction` で取るので、Monacoin Core に `txindex=1` が要ります。

Docker: `cp .env.example .env` で設定を書き、`docker compose up -d --build`（`index`・`addrindex`・`serve` の 3 つ。[docs/DEPLOY.md](docs/DEPLOY.md)）。

開発とテストは Linux・Windows で動きます（CI は Ubuntu の Node 22・24 と Windows の Node 24）。Windows では Node 24 を使ってください（Node 22 では better-sqlite3 の配布済みバイナリが無く、Visual Studio でのビルドが要ります）。運用は Linux（Docker）を想定しています。

`serve` は DB を読み取り専用で開くので、`index` と同時に動かします。`index` が先端に追いつくまで（手元の最後のブロックが Monacoin Core の高さ −1 より前の間）、JSON-RPC は counterblock と同じく HTTP 525 を返します。

### 提供するもの

| パス                                                           | 内容                                                                                                                                                                                                             |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`                                                        | この API サーバーの機能の一覧（有効・無効、CORS、回数の制限）。`/robots.txt` は全部を拒否                                                                                                                        |
| `POST /api`・`/api/`                                           | counterblock 互換の JSON-RPC（counterblock の 38 メソッドと独自の 2 メソッド。廃止した 15 メソッドはエラー）。一覧と引数は [docs/API.md](docs/API.md)                                                            |
| `GET /api`・`/api/`                                            | counterblock と同じキーの状態 JSON（200・500・510・511）                                                                                                                                                         |
| `GET /healthz`                                                 | `Healthy`（200）／`Unhealthy`（503）                                                                                                                                                                             |
| `/v2/*`                                                        | core の API v2 へそのまま転送（GET。POST は `MB_V2_POST_PATHS` だけ）。IP ごとのレート制限と、新しいブロックまでの GET のキャッシュ（mempool・compose・`/v2/bitcoin/*` は除く。`x-monapablock-cache: HIT/MISS`） |
| `GET /esplora/address/<a>/utxo`・`/txs`・`/txs/chain[/<txid>]` | Esplora 形式（アドレスの索引と Monacoin Core から作る。core の `--electrs-url` に `http://<host>:<port>/esplora` を指定できる）                                                                                  |
| `GET /ipfs/<cid>[/<path>]`                                     | IPFS の中身（`MB_IPFS`・`MB_IPFS_PROXY`）。チェーン上に出てきた CID だけを kubo から返す。既定では他サイトから使えない（`MB_IPFS_PROXY_CROSS_SITE`）                                                             |
| `GET /thumb/<cid>.webp`                                        | モナカードの画像の縮小版（WebP、`MB_THUMBS`）。まだ作っていなければ 404。既定で他サイトからも使える（`MB_THUMB_CROSS_SITE`）                                                                                     |
| `POST /api/upload_image`                                       | モナカード 2.0 の画像のアップロード（card.mona.jp 互換、`MB_MONACARD_UPLOAD`、既定は無効）。kubo に追加するだけでピン留めはしない（カードがチェーンに載ってから `index` がピン留め）                             |
| `GET /ui/`                                                     | Web UI（静的サイト、`MB_UI`）。`/ui/config.json` に UI が使う設定                                                                                                                                                |

モナカード（説明文が `{"monacard":{…,"cid":…}}` の資産）は counterblock（v9）には無かった機能で、monapablock が独自に持ちます（`get_monacard_info`・`get_monacards`。[docs/API.md](docs/API.md)）。チェーンに無い 1.0 のカード（card.mona.jp だけに登録されていたもの。2021 年に新規の受付を終了）は、写しを `share/monacard-v1.json` として同梱し、チェーン上でカードになったことの無い資産に限って `ver: "1"` で返します（`MB_MONACARD_V1`、既定で有効）。Web UI は 1.0 のカードに 2.0 への移行用の説明文を表示します。

counterblock（v9）との比較: `ADDR=<アドレス> node scripts/compare-cb.ts`（既定は公開 counterblock と `http://127.0.0.1:4130/api/`。公開 counterblock は 20 回/分なので 3.1 秒おきに問い合わせ、全ケースで数分かかる）。結果は `compare-out/`（両方の応答と `report.txt`）。`--reuse` で保存した外部の応答を使い回し、`--only get_markets_list,...` で絞り、`--pairs XMP/MONA,FOO/XMP` でペアを足す。設計上の違い（extended_*、24h・7d の窓など）は既定で比べない（`--strict` で比べる）。オプションはスクリプトの先頭に一覧。

負荷の測定: `ADDR=<アドレス> bash scripts/bench.sh http://127.0.0.1:4130`（autocannon を npx で使う。`MB_RATE_LIMIT=0` か同じホストから測る）。core まで届く数字を測るときは `serve` を `MB_V2_CACHE_MB=0` で起動します（スクリプトが最初に `/v2` のキャッシュの有無を表示）。

旧構成（counterblock・API v1）との比較の負荷試験: `node scripts/loadtest.ts init|prepare|check|run`（依存なし。`npm ci` は不要。URL と一覧は `loadtest-out/` に置き、コミットしない）。サーバー側の CPU・メモリは `bash scripts/sysmon.sh start|stop <出力先>`（5 秒ごとにプロセス別の CSV）。使い方はそれぞれのスクリプトの先頭に。

実測の目安（mainnet、20 接続、2 ワーカー）: キャッシュに当たる JSON-RPC・`/v2`・Esplora は毎秒 5,000〜95,000 件。キャッシュなしの `/v2/addresses/<a>/balances` は毎秒約 980 件・平均 20 ms で、core（waitress 10 スレッド）が上限です。`MB_CORE_CONCURRENCY`（既定 8）を上げても core は速くならないので、既定のままで構いません。

#### 公開・レート制限・ワーカー数

リバースプロキシの後ろでは `MB_TRUST_PROXY`（Caddy は `xff`、cloudflared は `cf`）を必ず設定してください（既定の `none` のままだと全員が 127.0.0.1 に見え、レート制限が効きません）。Caddy・cloudflared の設定例、counterblock の URL（`/_api`）を残す方法、ワーカー数とメモリの目安は [docs/DEPLOY.md](docs/DEPLOY.md) にあります。

core 自体を reparse・rollback したとき（ブロックのハッシュは同じで event_index が振り直される）は、`index` の起動時に検出して止まります。表示される高さで `reindex` してください。

DEX の約定（`trades` 表）は取り込み時に作ります。時価総額の履歴（`marketcap_history`）は `index` が先端に追いついたときに約定から作ります。counterblock が 10・30 分ごとに壁時計で計算していた市場の集計は、ブロックごとに先端のブロック時刻を「今」として計算します。`get_balance_history` の正規化した残高は counterblock と同じく credit・debit ごとに浮動小数で足したもの、非代替（NFT）の資産の `asset_longname` は counterblock と同じく null です（アセットグループの名前は持たない）。

`monapablock.db`・`addrindex.db` は開発版（v0.1.0 より前）のものを上げずに断ります（「development version … delete it」）。ファイルを消して `index`・`addrindex` で作り直してください。

## 設定（環境変数）

| 変数                          | 既定値                                                     | 内容                                                                                                                                                                                                                                                            |
| ----------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MB_NETWORK`                  | `mainnet`                                                  | `mainnet`・`testnet4`・`regtest`                                                                                                                                                                                                                                |
| `MB_DATA_DIR`                 | `~/.monapablock/<network>`                                 | DB の置き場（`~` は家のディレクトリに展開。network ごとに分ける）                                                                                                                                                                                               |
| `MB_CORE_URL`                 | `http://127.0.0.1:5030`（testnet4 15030、regtest 24000）   | counterparty-core（v11、Monaparty 版）の API v2。起動時に繋がらなければ繋がるまで待つ                                                                                                                                                                           |
| `MB_CORE_ZMQ_URL`             | なし                                                       | core の ZMQ（新ブロックの合図だけに使う）                                                                                                                                                                                                                       |
| `MB_POLL_INTERVAL_MS`         | `3000`                                                     | ZMQ が無いときのポーリング間隔                                                                                                                                                                                                                                  |
| `MB_START_BLOCK`              | mainnet 1158585、testnet4 79400、regtest 101               | `index` が取り込みを始める高さ（Monaparty の最初のブロック）                                                                                                                                                                                                    |
| `MB_MAX_REORG_DEPTH`          | `100`                                                      | `index` が巻き戻す再編成の深さの上限（超えると止まり、`reindex` を案内）                                                                                                                                                                                        |
| `MB_HOST`・`MB_PORT`          | `127.0.0.1`・4130（testnet4 14130、regtest 24200）         | 待ち受け（v9 の counterblock の 4100・14100 と重ならない番号）                                                                                                                                                                                                  |
| `MB_WORKERS`                  | `2`                                                        | API のワーカー数（プロセス）。1 つ約 100 MB、負荷とキャッシュで 250 MB 前後まで増える。下の「ワーカー数」                                                                                                                                                       |
| `MB_TRUST_PROXY`              | `none`                                                     | 客の IP を取るヘッダー: `none`（接続元）、`xff`（Caddy の `X-Forwarded-For`）、`cf`（cloudflared の `CF-Connecting-IP`）                                                                                                                                        |
| `MB_RPC_PATHS`                | `/api,/api/`                                               | JSON-RPC と状態 JSON を受けるパス                                                                                                                                                                                                                               |
| `MB_CORS_ALLOW_ORIGIN`        | `*`                                                        | JSON-RPC・状態 JSON（`MB_RPC_PATHS`）と `/v2/*` に付ける `Access-Control-Allow-Origin`。`none` で付けない。`/esplora/`・`/ipfs/`・`/thumb/` はそれぞれの `*_CROSS_SITE`                                                                                         |
| `MB_QUOTE_ASSETS`             | `MONA,XMONA,XMP,SPACEMONA,CHAOSMONA,MPYEN,MONANA`          | ペアの相手（quote）の優先順                                                                                                                                                                                                                                     |
| `MB_MARKET_LIST_QUOTE_ASSETS` | `XMP,XMONA,MONA`                                           | マーケット一覧の並び                                                                                                                                                                                                                                            |
| `MB_CORE_RPC_URL`             | なし（無効）                                               | core の API v1（`--enable-api-v1` のときの `--rpc-port`）。`proxy_to_counterpartyd` だけが使う。認証は `http://user:pass@host:port`                                                                                                                             |
| `MB_CORE_CONCURRENCY`         | `8`                                                        | 全ワーカー合計の core への同時リクエストの上限（各ワーカーは割った値。core の waitress は既定 10 スレッド）                                                                                                                                                     |
| `MB_RATE_LIMIT`               | `30`                                                       | `/v2/*`・`/esplora/*` の IP ごとの 30 秒間の制限回数（0 で無効）。counterblock 互換の JSON-RPC には掛けない                                                                                                                                                     |
| `MB_CB_RATE_LIMIT`            | `60`                                                       | counterblock 互換の JSON-RPC・状態 JSON の IP ごとの 30 秒間の制限回数（0 で無効）                                                                                                                                                                              |
| `MB_RATE_LIMIT_EXEMPT`        | `127.0.0.1,::1,::ffff:127.0.0.1`                           | レート制限しない IP（同じホストの core が Esplora を呼ぶため）                                                                                                                                                                                                  |
| `MB_V2_CACHE_MB`              | `64`                                                       | ワーカーごとの `/v2` 応答キャッシュの上限（MB、0 で無効。1 件 512 KB まで）                                                                                                                                                                                     |
| `MB_UPSTREAM_TIMEOUT_MS`      | `30000`                                                    | core・Monacoin Core への時間切れ                                                                                                                                                                                                                                |
| `MB_CORE_STALE_MS`            | `60000`                                                    | core が状態の問い合わせに答えない間、最後の状態を使い続ける時間（この間は手元で答えられる API を 525 にしない。`0` で使わない）                                                                                                                                 |
| `MB_RAW_TX_MAX_EVENTS`        | `20000`                                                    | `get_raw_transactions` で core から読むアドレスのイベント・注文の上限（超えるとエラー。`start_ts`・`end_ts` で範囲を狭めてもらう）                                                                                                                              |
| `MB_CACHE_ENTRIES`            | `5000`                                                     | ワーカーごとの応答キャッシュ（新しいブロックで空にする）                                                                                                                                                                                                        |
| `MB_V2_PROXY`                 | `true`                                                     | `/v2/*` を core へ転送する                                                                                                                                                                                                                                      |
| `MB_V2_POST_PATHS`            | `/v2/bitcoin/transactions,/v2/bitcoin/transactions/decode` | `/v2` の proxy で POST を許すパス                                                                                                                                                                                                                               |
| `MB_BODY_LIMIT`               | `1048576`                                                  | リクエスト本文の上限（バイト）                                                                                                                                                                                                                                  |
| `MB_BACKEND_RPC_URL`          | なし                                                       | Monacoin Core の RPC（`http://user:pass@host:port`）。`addrindex` に必須。Esplora の取引・入力（prevout）の取得にも使う（無ければ core の `/v2/bitcoin/transactions` 経由）                                                                                     |
| `MB_ADDR_UNDO_BLOCKS`         | `1000`                                                     | `addrindex` が再編成に備えて残すブロック数                                                                                                                                                                                                                      |
| `MB_ADDR_HISTORY`             | `50`                                                       | アドレスごとに残す直近の取引の数（Esplora の `/txs` は 25 件ずつ）                                                                                                                                                                                              |
| `MB_ADDR_BATCH`               | `50`                                                       | `addrindex` が 1 回の JSON-RPC バッチで取るブロック数                                                                                                                                                                                                           |
| `MB_ADDR_CACHE_MB`            | `128`                                                      | `addrindex` の SQLite のページキャッシュ（MB）                                                                                                                                                                                                                  |
| `MB_ADDR_MEMPOOL`             | `true`                                                     | `addrindex` が先端で Monacoin Core の mempool を写し、Esplora の `/utxo` に未承認の出力（`confirmed: false`）を加え、mempool で使用済みの出力を除く（core の `allow_unconfirmed_inputs`）。`serve` と `addrindex` の両方に渡す                                  |
| `MB_ADDR_MEMPOOL_MS`          | `1000`                                                     | 先端にいる間、`addrindex` が mempool を比べる（とブロックを確かめる）間隔。新しい取引だけを取り、変化があるときだけ書く                                                                                                                                         |
| `MB_IPFS`                     | `false`                                                    | IPFS（kubo）を使う機能（ピン留め・`ipfs://` の拡張情報・`/ipfs/`・縮小画像）をまとめて有効にする                                                                                                                                                                |
| `MB_IPFS_API_URL`             | `http://127.0.0.1:5001`                                    | IPFS（kubo）の API                                                                                                                                                                                                                                              |
| `MB_EXTINFO_FETCH`            | `true`                                                     | `index` が資産の拡張情報（説明文が .json の URL の資産）を 1 時間ごとに取得する。取得先は公開の http(s) だけ（私的・ループバック・リンクローカル等のアドレスは拒否）、ipfs:// は `MB_IPFS` が有効なときだけ                                                     |
| `MB_IPFS_PIN`                 | `true`                                                     | `index` がチェーン上の CID（モナカードの画像、`ipfs://` の拡張情報）を kubo にピン留めする（`MB_IPFS` が必要）                                                                                                                                                  |
| `MB_IPFS_PROXY`               | `true`                                                     | `/ipfs/<cid>` を有効にする（`MB_IPFS` が必要）                                                                                                                                                                                                                  |
| `MB_IPFS_PROXY_CROSS_SITE`    | `false`                                                    | `/ipfs/` を他のサイトからも使えるようにする（CORS `*`、cross-site の読み込みを許す）                                                                                                                                                                            |
| `MB_IPFS_PROXY_MAX_MB`        | `10`                                                       | `/ipfs/` で返す中身の上限                                                                                                                                                                                                                                       |
| `MB_IPFS_RATE_LIMIT`          | `30`                                                       | `/ipfs/` の IP ごとの 30 秒間の制限回数（0 で無効）                                                                                                                                                                                                             |
| `MB_IPFS_CACHE_MB`            | `64`                                                       | `/ipfs/` の中身をワーカーごとに保持する量                                                                                                                                                                                                                       |
| `MB_THUMBS`                   | `true`                                                     | `index` がモナカードの画像の縮小版を `MB_DATA_DIR/thumbs.db` に作り（`MB_IPFS` が必要）、`serve` が `/thumb/<cid>.webp` で返す                                                                                                                                  |
| `MB_THUMB_WIDTH`              | `420`                                                      | 縮小版の枠の幅（高さは幅 × 10 / 7。縦横比は保ち、拡大しない）                                                                                                                                                                                                   |
| `MB_THUMB_MAX_KB`             | `100`                                                      | 縮小版の大きさの上限。WebP の品質を制限内に収まるよう自動調整                                                                                                                                                                                                   |
| `MB_ESPLORA_CROSS_SITE`       | `true`                                                     | `/esplora/` を他のサイトのスクリプトからも読めるようにする（CORS `*`）                                                                                                                                                                                          |
| `MB_THUMB_CROSS_SITE`         | `true`                                                     | `/thumb/` を他のサイトからも使えるようにする（CORS `*`）。`false` で cross-site の読み込みを 403                                                                                                                                                                |
| `MB_THUMB_RATE_LIMIT`         | `200`                                                      | `/thumb/` の IP ごとの 30 秒間の制限回数（0 で無効）                                                                                                                                                                                                            |
| `MB_THUMB_CACHE_MB`           | `32`                                                       | 縮小版をワーカーごとに保持する量                                                                                                                                                                                                                                |
| `MB_MONACARD_V1`              | `true`                                                     | 1.0 のカードの一覧（`MB_MONACARD_V1_FILE`）を API で返し、その画像を `index` がピン留め・縮小する。チェーン上でカードになったことのある資産はチェーンが優先                                                                                                     |
| `MB_MONACARD_V1_FILE`         | 同梱の `share/monacard-v1.json`                            | 1.0 のカードの一覧（`node scripts/monacard-v1.ts` で作る）。読めないと起動しない                                                                                                                                                                                |
| `MB_MONACARD_UPLOAD`          | `false`                                                    | `POST /api/upload_image`（モナカード 2.0 の画像のアップロード）を有効にする（`MB_IPFS` が必要）                                                                                                                                                                 |
| `MB_UPLOAD_RATE_LIMIT`        | `10`                                                       | アップロードの IP ごとの 1 時間の回数（0 で無効）。127.0.0.1 も数える                                                                                                                                                                                           |
| `MB_UPLOAD_TOTAL_PER_HOUR`    | `200`                                                      | 全員あわせたアップロードの 1 時間の回数（0 で無効）                                                                                                                                                                                                             |
| `MB_UI`                       | `true`                                                     | Web UI を `/ui/` で配る                                                                                                                                                                                                                                         |
| `MB_UI_BROWSE`                | `false`                                                    | UI のモナカード・マーケット・ディスペンサーの一覧で、最初の 1 ページより先も見られるようにする（既定では検索したときだけ）                                                                                                                                      |
| `MB_UI_MARKET_QUOTES`         | `XMP,MPYEN,MONANA`                                         | UI のマーケットの「相手の資産」の選択肢（「すべて」はこれらの合計）                                                                                                                                                                                             |
| `MB_UI_IPFS_GATEWAY`          | `MB_IPFS_PROXY` なら `/ipfs/`、でなければなし              | UI の資産の画面の「原寸の画像を開く」の URL の先頭（`/ipfs/` か `https://<ゲートウェイ>/ipfs/`）。`none` で出さない。一覧・資産の画面の画像は縮小版だけを使う                                                                                                   |
| `MB_V9_URL`                   | なし（照合しない）                                         | v9（Monaparty v9 の counterblock）の JSON-RPC の URL（例 `https://monapa.electrum-mona.org/_api`）。設定すると直近のブロックの `ledger_hash`・`txlist_hash` を v9 と比べ、台帳が違う・v9 を確かめられない間は台帳を使う API を 503 にする（docs/API.md の 1-4） |
| `MB_V9_INTERVAL_MS`           | `90000`                                                    | v9 との照合の間隔（1 回に v9 へ 2 リクエスト。最小 10000）                                                                                                                                                                                                      |
| `MB_V9_DEPTH`                 | `10`                                                       | 1 回の照合で比べる直近のブロック数（1〜249。再編成で入れ替わったブロックも次の回に比べ直す）                                                                                                                                                                    |
| `MB_V9_MISMATCH_CHECKS`       | `3`                                                        | 台帳のハッシュの違いがこの回数続けて見えたら API を止める（`MB_V9_MISMATCH_MIN` も満たすとき。公開の v9 ノードが 1〜2 分だけおかしな値を返すことへの備え）                                                                                                      |
| `MB_V9_MISMATCH_MIN`          | `5`                                                        | 台帳のハッシュの違いが、最初に見えてからこの分数以上続いたら API を止める                                                                                                                                                                                       |
| `MB_V9_ERROR_GRACE_MIN`       | `60`                                                       | v9 が答えない・エラーを返す状態がこの分数続いたら API を止める                                                                                                                                                                                                  |
| `MB_V9_LAG_GRACE_MIN`         | `240`                                                      | v9 が遅れている（3 ブロックより多く遅れる、またはブロックハッシュが違って比べられない）状態がこの分数続いたら API を止める                                                                                                                                      |
| `MB_V9_BEHIND_GRACE_MIN`      | `15`                                                       | v11 が v9 より遅れている（3 ブロックより多く）、または core が照合に答えない状態がこの分数続いたら API を止める                                                                                                                                                 |
| `MB_MIN_PEERS`                | `1`（regtest は `0`）                                      | Monacoin Core の接続数がこれより少ない間、取引の送信を断り `/healthz` を 503 にする（`0` で確かめない。接続数は `addrindex` が記録する）                                                                                                                        |
| `MB_TIP_MAX_AGE_MIN`          | `60`（mainnet 以外は `0`）                                 | 最後のブロックがこの分数より古いと `/healthz` を 503 にする（`0` で見ない）                                                                                                                                                                                     |
| `MB_LOG_LEVEL`                | `info`                                                     | ログの詳しさ                                                                                                                                                                                                                                                    |
| `MB_LOG_INTERVAL_MS`          | `60000`                                                    | `index`（同期中 `indexing`、先端で `status`）・`addrindex`（`progress`）・縮小画像の worker（`thumbnails`）が進み具合とメモリ（`rssMb`・`heapUsedMb`・`heapTotalMb`・`externalMb`・`arrayBuffersMb`）をログに出す間隔                                           |

## ライセンス

MIT
