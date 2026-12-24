# 設置と運用

monapablock を動かすための手順と注意です。API は [API.md](API.md)、counterblock からの乗り換えは [MIGRATION.md](MIGRATION.md)、設定の一覧は [README.md](../README.md#設定環境変数) を見てください。

## 1. 構成

```
外部 ── Caddy／cloudflared（HTTPS）── monapablock serve（127.0.0.1:4130）
                                         ├ /api       JSON-RPC・状態 JSON
                                         ├ /v2/*      → counterparty-core の API v2
                                         ├ /esplora/* ← counterparty-core も --electrs-url で参照
                                         ├ /ipfs/・/thumb/ → kubo・thumbs.db（任意）
                                         └ /ui/

counterparty-core v11 ── API v2 ──▶ monapablock index ─────▶ monapablock.db・thumbs.db ─┐
Monacoin Core ─ RPC ──────────────▶ monapablock addrindex ─▶ addrindex.db ─────────────┴▶ serve
```

| プロセス    | 役目                                                                                               | 読むもの                     |
| ----------- | -------------------------------------------------------------------------------------------------- | ---------------------------- |
| `index`     | core のイベントを取り込み、集計（市場・残高の履歴など）・拡張情報の取得・IPFS のピン留め・縮小画像 | core の API v2、kubo（任意） |
| `addrindex` | UTXO・アドレスの直近の取引・公開鍵の索引、mempool の写し                                           | Monacoin Core の RPC         |
| `serve`     | API と UI（読み取り専用）                                                                          | 上の DB、core、Monacoin Core |

- 3 つは別々のプロセスです。**起動の順番は自由**で、`serve` は DB がまだ無くても動き始めます（JSON-RPC は 503、Esplora は `addrindex` の DB ができてから）。
- DB は `MB_DATA_DIR`（既定 `~/.monapablock/<network>`）に置きます。3 プロセスに同じ `MB_DATA_DIR`・`MB_NETWORK` を渡してください。
- **設定は環境変数だけ**です（`.env` は読みません）。シェルで `A=x cmd1 & cmd2 &` と並べると 2 つ目には `A` が付かないので注意してください。

## 2. 必要なもの

- **counterparty-core v11（Monaparty 版）** の API v2（`MB_CORE_URL`、mainnet 既定 `http://127.0.0.1:5030`）。
- **Monacoin Core**（`txindex=1`）の RPC（`MB_BACKEND_RPC_URL=http://user:pass@127.0.0.1:9402`）。`addrindex` に必須、`serve` も Esplora の取引の中身に使います。
- Node.js 22.18 以上（推奨 24 LTS）、または Docker。
- （任意）IPFS の kubo（`MB_IPFS_API_URL`、既定 `http://127.0.0.1:5001`）。
- ディスク: mainnet で monapablock.db 約 1 GB、addrindex.db は UTXO の数に比例（SSD を推奨）。

初回の同期の目安（mainnet）: `index` は 2 時間弱、`addrindex` は genesis から数時間。

## 3. 直接動かす

```sh
git clone https://github.com/namuyan/monapablock && cd monapablock
npm ci --omit=dev --ignore-scripts   # ビルド済みのバイナリを使う（Python・コンパイラは不要）
export MB_NETWORK=mainnet MB_BACKEND_RPC_URL=http://user:pass@127.0.0.1:9402
node src/cli.ts config      # 設定の確認（パスワードは伏せて表示）
node src/cli.ts index &     # それぞれ別の端末・サービスで
node src/cli.ts addrindex &
node src/cli.ts serve
```

systemd で動かすときは、3 つを別々のユニットにし、`Environment=`（または `EnvironmentFile=`）で同じ設定を渡します。

```ini
# /etc/systemd/system/monapablock-index.service（addrindex・serve も同じ形）
[Unit]
Description=monapablock index
After=network-online.target

[Service]
User=monapa
WorkingDirectory=/opt/monapablock
EnvironmentFile=/etc/monapablock/mainnet.env
ExecStart=/usr/bin/node src/cli.ts index
Restart=on-failure
KillSignal=SIGTERM
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
```

`EnvironmentFile` は systemd が読むファイルで、`MB_NETWORK=mainnet` のように 1 行に 1 つ書きます。

## 4. Docker Compose

`compose.yaml` は 1 つのイメージで `index`・`addrindex`・`serve` を動かします。core・Monacoin Core・kubo はホストで動いている前提で、コンテナはホストのネットワーク（`network_mode: host`）を使い、`127.0.0.1` でそれらに届きます。

```sh
cp .env.example .env        # MB_DATA_HOST_DIR・MB_BACKEND_RPC_URL などを書く
mkdir -p data/mainnet && sudo chown 1000:1000 data/mainnet   # コンテナの node ユーザーが書けるように
docker compose up -d --build
docker compose logs -f index
```

- `.env` は docker compose が読み、全部の `MB_*` を 3 つのコンテナに渡します。`MB_DATA_DIR` はコンテナの中で `/data` なので `.env` に書かないでください。
- `serve` はホストのネットワークで `127.0.0.1:4130` だけで待ち受けます（`MB_HOST` を書かない限り）。外へは Caddy・cloudflared で出します。
- testnet4 も動かすときは、別のディレクトリに `.env`（`MB_NETWORK=testnet4`、別の `MB_DATA_HOST_DIR`・`MB_PORT`・`MB_CORE_URL`）を用意し、`docker compose -p monapablock-testnet4 up -d` のようにプロジェクト名を分けます。
- イメージだけを使うなら: `docker build -t monapablock .` → `docker run --network host -v <dir>:/data -e MB_HOST=127.0.0.1 -e … monapablock index`（`addrindex`・`serve` も同じイメージ）。

## 5. counterparty-core との接続

- core の compose（取引の組み立て）が UTXO を monapablock から取るように、core を `--electrs-url http://127.0.0.1:4130/esplora` 付きで起動します。
- **`MB_ADDR_MEMPOOL`（既定 true）は `addrindex` と `serve` の両方に渡します**。`addrindex` が mempool を写し、`serve` の `/esplora/.../utxo` が未承認の出力（`confirmed: false`）を返すので、compose の `allow_unconfirmed_inputs=true` が効きます（`/txs` と `get_chain_address_info` の未承認の残高・取引も同じ写しから）。
- core は同じホストから Esplora を呼ぶので、レート制限の対象外にしておく必要があります。**`MB_RATE_LIMIT_EXEMPT` は既定（`127.0.0.1,::1,::ffff:127.0.0.1`）を置き換える**ので、変えるときも 127.0.0.1 系を必ず残してください。
- core を reparse・rollback したとき（ブロックのハッシュは同じで event_index が振り直される）は、`index` が起動時に検出して止まります。表示される高さで `node src/cli.ts reindex <高さ>` してください。

## 6. 外へ公開する

`serve` は `127.0.0.1` で待ち受け、HTTPS の終端は前段に任せます。**`MB_PORT` にはプロキシ以外から届かないようにしてください**（客の IP のヘッダーを書き換えられるため）。

### Caddy

```
example.com {
	rewrite /_api /api/
	rewrite /_api/ /api/
	reverse_proxy 127.0.0.1:4130
}
```

`MB_TRUST_PROXY=xff`（`X-Forwarded-For` の最後の IP を使う）。`rewrite` は counterblock の URL（`/_api`）を残すときだけ。

### cloudflared

```yaml
ingress:
  - hostname: example.com
    service: http://127.0.0.1:4130
  - service: http_status:404
```

`MB_TRUST_PROXY=cf`（`CF-Connecting-IP` を使う）。counterblock の URL を残すときは `MB_RPC_PATHS=/api,/api/,/_api,/_api/` で monapablock 自身に `/_api` を受けさせます。

### レート制限

`MB_TRUST_PROXY` が `none`（既定）のままだと、プロキシ経由の客は全員 127.0.0.1 に見え、制限の対象外になります（`serve` の起動時に警告が出ます）。回数の既定は API.md の 1-1。ヘッダーの無い要求（同じホストの core からの `/esplora/` など）は接続元の IP で数えます。

## 7. IPFS と縮小画像

- `MB_IPFS=true` で、ピン留め（`MB_IPFS_PIN`）・`ipfs://` の拡張情報・`/ipfs/`（`MB_IPFS_PROXY`）・縮小画像（`MB_THUMBS`）がまとめて有効になります。**付けないと IPFS 系は全部止まっています**。
- **kubo の API（5001）は外に出さないでください**。monapablock は kubo に `offline=true` で問い合わせ、チェーン上に出てきた CID だけを返します。
- `index` は追いついている間、5 分ごとにモナカードの画像と `ipfs://` の拡張情報を kubo にピン留めします（ログ `IPFS pins`）。失敗は 5 分から倍々に、最長 1 日の間隔で試し直します。
- `/ipfs/` は既定で他サイトから使えません（`MB_IPFS_PROXY_CROSS_SITE=false`）。原寸の画像を別の公開ゲートウェイで見せるなら `MB_UI_IPFS_GATEWAY=https://<ゲートウェイ>/ipfs/`。
- モナカード 1.0 のカード（チェーンに無い。`share/monacard-v1.json`）の画像もピン留め・縮小の対象です（`MB_MONACARD_V1`、既定で有効）。一覧は凍結されたデータで、更新は不要です。
- 画像のアップロード（`POST /api/upload_image`）は `MB_MONACARD_UPLOAD=true` で有効になります（既定は無効）。外から書き込める入口なので、使う場合は次を守ってください。
  - `MB_TRUST_PROXY` を正しく設定する（アップロードの回数制限は 127.0.0.1 も数えるので、設定が無いと全員で 1 つの枠を使い切ります）。
  - アップロードはピン留めしません。kubo のガベージコレクション（`ipfs daemon --enable-gc` や定期的な `ipfs repo gc`）を使うと、カードに使われなかった画像が消えます。ただし、アップロードから取引の承認・ピン留め（5 分ごと）までの間に GC が走ると画像が消えるので、GC の間隔は 1 日以上にしてください。GC を使わない場合、使われなかった画像は残り続けます。
  - cloudflared・Caddy の本文の上限を 11 MB 以上にする（Cloudflare の無料プランは 100 MB まで）。
- 縮小画像は `MB_DATA_DIR/thumbs.db`（SQLite）に入ります。未作成が多いとき（初回など）は `index` が子プロセス `thumbs-worker` で順に作り、それ以外は待ち時間に 1 枚ずつ作ります（ログ `thumbnails`）。kubo が止まっている間は待ち、戻れば次のブロックか 5 分以内に再開します。`thumbs.db` は消しても作り直されます（monapablock.db の作り直しの影響は受けません）。

## 8. serve のワーカーとメモリ

- `MB_WORKERS`（既定 2）は起動時に固定です。2 ワーカーで、混合の要求を毎秒 160 件（p95 約 0.5 秒）捌けました（`docs/SPAMTEST.md`）。CPU に余裕があれば 4 でも構いません。1 つ 100〜250 MB、混むと一時的にそれ以上になり、後で戻ります。
- `MB_WORKERS` が 2 以上のときは親プロセスがワーカーを見張り、**ワーカーを kill すると作り直します**。止めるときは親（`serve` のプロセス）を止めてください。
- `index` は初回の同期の間に V8 のヒープが広がり、同期の後もしばらく 1 GB 前後を持ったままのことがあります（漏れではなく、使っている量 `heapUsedMb` は小さい）。**再起動すれば 250 MB 前後で安定します**。気になる場合は同期の後に一度再起動するか、`NODE_OPTIONS=--max-old-space-size=192` を付けてください（同期が 5% ほど遅くなります）。
- `index`・`addrindex` は `MB_LOG_INTERVAL_MS`（既定 1 分）ごとに進み具合とメモリ（`rssMb`・`heapUsedMb`・`heapTotalMb`）をログに出します。

## 9. 監視

- `GET /healthz`: 正常なら `Healthy`（200）。追いついていない、Monacoin Core の接続が無い、最後のブロックが古い、v9 より遅れて API を止めているときは 503。理由は応答に出さず、`serve` のログの `unhealthy`（`reasons`）に出します。
- `GET /api`: counterblock と同じ状態 JSON（API.md の 3 章）。`MB_V9_URL` を設定していれば `v9_guard` に v9 との照合の状態が入り、止めている間は 503（API.md の 1-4）。
- v9 との照合のログ（名前 `v9-guard`）: 一致に戻ると `v9 guard: v9 and v11 match`、遅れ・届かないと `v9 guard: lagging`／`behind`／`core_unreachable`／`unreachable`、API を止めると `v9 guard: ledger APIs stopped`（error）。
- 接続のログ（`addrindex`）: 接続が 0 になると `Monacoin Core has no peers`、戻ると `Monacoin Core has peers again`。
- `node src/cli.ts status`: 取り込んだ高さ（`index`・`addrindex`）と Monacoin Core の接続数（`monacoin_peers`）。
- ログ: `index` は同期中 `indexing`、先端で `status`。core が答えないと `core check failed; using its last answer for a while`、戻ると `core answers again`（その間 `MB_CORE_STALE_MS` を過ぎると JSON-RPC が 525）。

接続数・切断の理由・内部のアドレスは、公開の応答には出しません。どの Monacoin Core がこのサーバーのものかを探す手がかりになるためです。エラー文の中のアドレスは `<upstream>` に置き換え、元の文はログに残します。

### Monacoin Core の場所を知られたくないとき

- `monacoin.conf` に `listen=0`。外から直接つなげなくなり、取引を送り込んで API の反応を見る方法で特定されにくくなります。外向きの接続だけでも同期・送信できます。
- 未承認の取引（`/v2/mempool/*`、Esplora の `/txs` など）と送信の API は、その性質上、P2P 側の観察と突き合わせる手がかりになります。P2P の通信を別の IP（VPN や VPS の SOCKS5 プロキシ、`proxy=`）から出すと、特定されてもサーバーの IP は出ません。
- 同じ IP で kubo を動かすと、既定では持っている CID を自分の IP で DHT に知らせます。モナカードをまとめて持つノードは目立つので、知られたくなければ `Provide.Enabled` を `false` にする（他のノードから画像を見つけられなくなります）か、別の IP に分けてください。
- 同じ IP を指す別のドメイン（DDNS など）を残さないでください。

## 10. DB の作り直し

| 場合                                                | すること                                                                                                                                         |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| core を reparse・rollback した                      | `index` を止め、`node src/cli.ts reindex <高さ>`（省略で全部）→ `index`                                                                          |
| `MB_MAX_REORG_DEPTH`（100）より深い再編成           | 同上（エラーに案内が出る）                                                                                                                       |
| `addrindex` の undo（1,000 ブロック）より深い再編成 | `addrindex` を止め、`addrindex.db` を消して `addrindex` を起動                                                                                   |
| 開発版（v0.1.0 より前）の DB                        | `monapablock.db`・`addrindex.db` は「development version … delete it」で断るので、消して作り直す                                                 |
| regtest の `--reset`                                | **先に monapablock の 3 プロセスを止め、`~/.monapablock/regtest` を消す**。止めずに置き換えると `addrindex` は「the chain was replaced」で止まる |

`serve` は `monapablock.db` が無い・入れ替わった間も動き続け、10 秒ごとに開き直します。

## 11. よくある問題

| 症状                                                                                           | 原因と対処                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `addrindex` が `HTTP 401 (check credentials)`                                                  | `MB_BACKEND_RPC_URL` のユーザー名・パスワードの誤り                                                                                                                                         |
| JSON-RPC がずっと 525                                                                          | `index` が追いついていない、または core が `MB_CORE_STALE_MS` を超えて答えていない                                                                                                          |
| JSON-RPC が 503 `index is not available`                                                       | `index` をまだ動かしていない、`MB_DATA_DIR`・`MB_NETWORK` が `serve` と違う、開発版の DB                                                                                                    |
| 送信が `This server cannot send transactions now…` で断られる、`unhealthy` のログが `no_peers` | Monacoin Core の接続が 0。`getnetworkinfo` と `debug.log` で接続（Tor なら `proxy`・`onlynet`）を確かめる。接続 0 の間に mempool に入った取引は、戻った後に `sendrawtransaction` で送り直す |
| 全員が同じ回数制限を受ける／制限が効かない                                                     | `MB_TRUST_PROXY` の設定（6 章）                                                                                                                                                             |
| `/ipfs/`・`/thumb/` が 404 のまま                                                              | `MB_IPFS=true` が無い、kubo が動いていない、まだピン留め・縮小していない                                                                                                                    |
| 起動時に `cannot read the Monacard 1.0 list`                                                   | `MB_MONACARD_V1_FILE` の誤り・`share/` が無い。使わないなら `MB_MONACARD_V1=false`                                                                                                          |
| `/api/upload_image` が 404                                                                     | `MB_MONACARD_UPLOAD=true` と `MB_IPFS=true` の両方が要る                                                                                                                                    |
| Windows で `npm ci` が失敗する                                                                 | Node 22 では better-sqlite3 のビルド済みが無い。Node 24 を使う（運用は Linux を推奨）                                                                                                       |
