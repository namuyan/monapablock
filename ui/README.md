# monapablock Web UI

`serve` が `/ui/` で配る静的サイトです。ビルドの手順はありません（`.js` をそのまま配る）。
鍵・署名・送信は扱いません。API（`/api/` の JSON-RPC と `/v2/`）の動きを確かめ、
自分のサイトやツールを作るときの見本として使うためのものです。

## 構成

| 場所              | 内容                                                                                                                                                      |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lib/`            | **フレームワークに依存しない部品**。そのまま他のプロジェクトへ写して使えます（依存なし、ES モジュール）                                                   |
| `lib/client.js`   | `MonapaClient`: JSON-RPC（`rpc(method, params)`）と API v2（`v2(path, query)`）。失敗は `ApiError`（`kind`: network・http・rpc・parse）                   |
| `lib/json.js`     | 2^53 を超える整数を BigInt のまま読む `parseJson`・書く `stringifyJson`                                                                                   |
| `lib/format.js`   | 数量の正規化（`normalizeQuantity`、BigInt で正確に）、桁区切り、時刻、検索語の判定                                                                        |
| `lib/monacard.js` | モナカードの説明文の解釈（`parseMonacard`）、縮小画像の URL（`thumbUrl`）、原寸の URL（`ipfsUrl`）                                                        |
| `lib/decode.js`   | トランザクションの読み取り（`decodeTransaction`。TxParser の代わり。解析は counterparty-core の `/v2/transactions/info`・`unpack` が行う）                |
| `components.js`   | Vue の共通部品（読み込み中・空・エラーの表示、通信の記録と curl のコピー、資産・アドレスのリンク）                                                        |
| `pages/`          | 画面（トップ、マーケット、ペア、資産、アドレス、モナカード、tx を読む、API コンソール）。各画面の下の「この画面の通信」に、実際に送ったリクエストが出ます |
| `messages.js`     | 画面の文言（日本語）。訳すときは同じキーのオブジェクトを足して `setMessages`                                                                              |
| `vendor/`         | Vue 3（`vue.esm-browser.prod.js`）と uPlot。どちらも MIT                                                                                                  |

## 例: lib だけを使う

```js
import { MonapaClient } from "./lib/client.js";
import { normalizeQuantity } from "./lib/format.js";
import { parseMonacard, thumbUrl } from "./lib/monacard.js";

const api = new MonapaClient({ base: "https://monapablock.example.org" });
const [asset] = await api.rpc("get_assets_info", { assetsList: ["DAMP"] });
console.log(normalizeQuantity(asset.supply, asset.divisible));
const card = parseMonacard(asset.description);
// 縮小画像（WebP、数十 KB。他サイトからも使える）
if (card) console.log(thumbUrl(card.cid, "https://monapablock.example.org/thumb/"));
```

## 別の場所に置く

`ui/` を丸ごと別の静的サーバーへ置くときは、`config.json` を作って API の場所を書きます
（monapablock 側は `MB_CORS_ALLOW_ORIGIN` で CORS を許可。`/thumb/` は既定で他サイトから
使えます。原寸の画像へのリンクを `/ipfs/` にするなら `MB_IPFS_PROXY_CROSS_SITE=true` も）。

```json
{
  "api_base": "https://monapablock.example.org",
  "rpc_path": "/api/",
  "network": "mainnet",
  "thumb_base": "https://monapablock.example.org/thumb/",
  "ipfs_gateway": "https://monapablock.example.org/ipfs/",
  "market_quotes": ["XMP", "MPYEN", "MONANA"]
}
```

## 設定（monapablock 側）

- `MB_UI`（既定 `true`）: `/ui/` を配る
- `MB_UI_MARKET_QUOTES`（既定 `XMP,MPYEN,MONANA`）: マーケットの「相手の資産」の選択肢（`config.json` の `market_quotes`）。「すべて」はこれらの合計（`get_markets_list` は `quote_asset` を省くと XMP・XMONA 建てだけを返すため、資産ごとに呼ぶ）
- `MB_UI_BROWSE`（既定 `false`）: モナカード・マーケット・ディスペンサーの一覧で、最初の 1 ページより先も表示する（既定では検索したときだけ）
- `MB_THUMBS`（既定 `true`）: カード画像は monapablock の `/thumb/`（縮小版）だけを使う（原寸は最大 10 MB と重いため）。`false` で画像を出さない
- `MB_UI_IPFS_GATEWAY`: 資産の画面の「原寸の画像を開く」の URL の先頭。`/ipfs/`（monapablock の proxy、`MB_IPFS_PROXY=true` のときの既定）か外部のゲートウェイ。`none` でリンクを出さない

ページには Content-Security-Policy を付けています。Vue がテンプレートを実行時に組み立てるため
`script-src 'unsafe-eval'` が必要です（ビルドしない代わり）。`v-html` は使っていません。
