# counterblock（Monaparty v9）からの移行

counterblock を使っていたアプリ・サーバーを monapablock（Monaparty v11）へ移すときの違いをまとめます。メソッドの一覧と引数は [API.md](API.md)、設置は [DEPLOY.md](DEPLOY.md) を見てください。

**方針**: counterblock の JSON-RPC は、メソッド名・引数・応答の形をできるだけそのまま残しました。多くのアプリは URL を変えるだけで動きます。違いは、v11 で仕組みが変わったもの・v9 の不具合・運用上の上限です。

## 1. まず変えること

| v9                                           | monapablock                                                                                    |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `https://<host>/_api`（JSON-RPC・状態 JSON） | `https://<host>/api/`（Caddy などで `/_api` を書き換えれば URL は残せる。DEPLOY.md）           |
| `proxy_to_counterpartyd`（API v1）           | 既定で無効。**API v2（`/v2/*`）を使う**。どうしても要るときだけ `MB_CORE_RPC_URL` で v1 へ転送 |
| indexd・insight（UTXO・アドレスの履歴）      | monapablock の `addrindex` と Esplora 形式の `/esplora/*`                                      |
| counterwallet 用のメソッド（15 個）          | 廃止（エラーを返す。4 章）                                                                     |
| レート制限なし（公開サーバーによる）         | JSON-RPC にも IP ごとの制限（既定 60 回／30 秒、`MB_CB_RATE_LIMIT`）。超えると HTTP 429        |

## 2. どのメソッドにも関わる違い

- **`message_index` は v11 の `event_index`** です。v9 の番号とはつながりません。保存していた番号は使えないので、取り直してください。
- **数値の表記**: Python の `1.0`・`0.0` は `1`・`0` になります（JSON としては同じ値。文字列として比べていると違って見える）。
- **大きな整数**は丸めずに JSON の数値で返します（v9 と同じ）。
- **並び**: v9 の MongoDB で順序が決まっていなかった所（同じ値のもの）は、monapablock では登録順などに決めています。
- **時刻の基準**: v9 が壁時計で 10・30 分ごとに計算していた市場の集計は、ブロックの時刻で計算します（5 章）。
- **未承認の取引**: `addrindex` が写した mempool を `get_chain_address_info` と Esplora の `/utxo`・`/txs` に反映します（4 章・6 章）。ほかの JSON-RPC は承認済みだけです。
- **追いついていないとき**の HTTP 525 は v9 と同じ。`index` の DB が無い間は 503 です。

## 3. メソッドごとの違い

### チェーン・アドレス

| メソッド                 | 違い                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_insight_block_info` | 未対応（エラー）。insight は無い                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `get_chain_address_info` | `balance` は承認済みの UTXO の和（mempool で使った分も含む）、`unconfirmed*` は **mempool で受け取った分 − 使った分**（insight と同じ。使うとマイナスになる）。`uxtos` は `/utxo` と同じく mempool で使われた出力を除き、未承認の出力を `confirmations: 0` で後ろに足す。`last_txns` は mempool の取引（新しい順）の後に**承認済みの直近 50 件・新しい順**（v9 は全件）。承認済みの UTXO は v9 と一致。残高は satoshi の整数で足すので、v9 で出ることがあった浮動小数の端数（`balanceSat` の `"….00003"` など）は出ない |
| `get_chain_txns_status`  | 正しい承認数を返す（v9 は承認済みでも 0 を返す不具合があった）                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `get_pubkey_for_address` | 公開鍵が分かるのは、一度でも支払ったアドレスか P2PK で受け取ったアドレスだけ                                                                                                                                                                                                                                                                                                                                                                                                                                            |

### 残高・burn・ディスペンサー

| メソッド                  | 違い                                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------------------- |
| `get_normalized_balances` | 残高 0 でも所有している資産を短い形で足す                                                             |
| `get_escrowed_balances`   | 保留中の bet match を含めない（bet は本番では使えない）                                               |
| `get_dispenses`           | `remaining` は `null`。`source`・`destination` は v9 と同じ意味（v11 では入れ替わっているのを戻した） |

### 資産・統計

| メソッド                                       | 違い                                                                                                 |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `get_asset_history`・`get_asset_extended_info` | v9 と同じく資産名だけ（longname は不可）。MONA・XMP の `get_asset_history` は v9 と同じく `KeyError` |
| `get_assets_names_and_longnames`               | 並びは XMP・MONA が先、あとは登録順（v9 は MongoDB の自然順）                                        |
| `get_transaction_stats`                        | カテゴリの並びは名前順                                                                               |

### 拡張情報（`get_asset_extended_info`）

- 取りに行くのは `index` が追いついている間、1 時間ごと。状態は v9 と同じく needfetch → valid／invalid／error で、**取得した時点で決まります**（v9 で valid だったものでも、今そのドメインが無ければ error）。
- TLS の証明書を検証します。私的・ループバック・リンクローカルのアドレス（名前解決後、リダイレクト先も）には取りに行きません。
- 画像は保存しません（v9 の `/_asset_img/` はありません。`valid_image` は `null`）。
- エラーの文面は v9 と違います。

### DEX・マーケット

| メソッド                                                                    | 違い                                                                     |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `get_market_info`・`get_market_info_leaderboard`・`get_markets_list` の価格 | **資産の最後の取引の時点**で計算します（5 章）                           |
| 24 時間・7 日の値                                                           | 先端のブロックの時刻から数えます                                         |
| `get_markets_list`                                                          | 同じ出来高のペアの並びは決まった順。`last_updated` はブロックの時刻      |
| `get_market_cap_history`                                                    | XMP の系列は、XMP の供給量の履歴が無いので v9 と一致しないことがあります |

v9 の癖は残しています（`24h_summary.vol` は base 側だけ、`24h_ohlc_in_xmp` は XMP が base のペアだけ、`order_by` に base_asset・quote_asset を渡すと `KeyError` など）。

### メッセージ

| メソッド                            | 違い                                                                                                                                                                                                                                         |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 全般                                | 約定のとき v11 は「注文の更新（open）」と「filled」の 2 つを出す（v9 は 1 つ）。assetgroups のメッセージは v11 に無い                                                                                                                        |
| `get_last_n_messages`               | 最大 1,000 件（v9 と同じ）                                                                                                                                                                                                                   |
| `get_messagefeed_messages_by_index` | **1 回 1,000 件まで**（v9 は無制限）                                                                                                                                                                                                         |
| `get_raw_transactions`              | 指定した期間のアドレスのイベント・注文が `MB_RAW_TX_MAX_EVENTS`（既定 20,000）を超えるとエラー（`… has more than N events in this range; narrow it with start_ts and end_ts …`）。`start_ts`・`end_ts` で区切って呼んでください。bets 系は空 |
| ディスペンサーの払い出し            | `remaining` は `null`                                                                                                                                                                                                                        |

### 状態

| メソッド・パス | 違い                                                                                          |
| -------------- | --------------------------------------------------------------------------------------------- |
| `is_ready`     | `cw_last_message_seq` は 0、`country` は `unknown`、`quick_buy_enable` は `false`             |
| 状態 JSON      | `counterblock_ver` は `monapablock <版>`。core が答えない間 `counterparty-server` は `NOT OK` |

## 4. 廃止したメソッド

counterwallet・bet・feed 用の次の 15 メソッドは、呼ぶと `Server error`（`… is not available in monapablock (removed); see MIGRATION.md`）を返します。

`convert_armory_signedtx_to_raw_hex`、`create_armory_utx`、`create_support_case`、`get_preferences`、`store_preferences`、`get_latest_wallet_messages`、`get_wallet_stats`、`get_users_pairs`、`get_reflected_host_info`、`get_vennd_machine`、`get_bets`、`get_user_bets`、`get_feed`、`get_feeds_by_source`、`parse_base64_feed`

## 5. 市場の価格の時刻の基準

v9 は、資産が取引されたときと、**ノードが初めて追いついたとき**（そのときの壁時計から 10 日の窓）に価格を計算し直していました。そのため、v9 のノードが同期した時期より前に最後の取引があった資産は、v9 では価格が `null` のままでした（MONA の `total_supply` もそのノードが同期した頃の値で止まっていた）。

monapablock は、価格の要約（`price_in_*`・`aggregated_*`・`total_supply`・`market_cap_in_*`）を**資産の最後の取引の時刻**で計算します。ノードを同期した時期に左右されず、どのノードでも同じ値になります。24 時間・7 日の値は先端のブロックの時刻を「今」として数えます。

## 6. UTXO・アドレス（indexd・insight の代わり）

- **`/esplora/address/<a>/utxo`**: 承認済みの UTXO に加え、mempool の出力（`"status": {"confirmed": false}`）を後ろに足し、mempool ですでに使われた出力を除きます（実際の Esplora と同じ）。counterparty-core の compose に `allow_unconfirmed_inputs=true` を付ければ、UTXO の少ないアドレスでも承認を待たずに続けて送れます。送金から反映まで最大 1 秒ほどかかります。
- **`/txs`** は先頭に mempool の取引（最大 50 件、`"status": {"confirmed": false}`）、その後に承認済みを Esplora と同じく 25 件ずつ（`/txs/chain/<最後の txid>` で次）。1 件ごとに入力の `prevout` も含むので、1 ページが数百 KB になることがあります。アドレスごとに直近 50 件（`MB_ADDR_HISTORY`）までしか持ちません。
- `/utxo` はページ分けなしの全件です。
- 再編成で巻き戻したとき、件数の上限で消えた古い履歴は戻りません。

## 7. monapablock で増えたもの

- **モナカード**: `get_monacard_info`・`get_monacards`（API.md）。説明文の扱いは counterblock と同じ（作成時と、数量 0 の説明文の変更）で、発行の追加・ロックの空の説明文ではカードは消えません。
- **モナカード 1.0**: チェーンに無い 1.0 のカードを、同梱の写しから `ver: "1"`・`source: "v1"` で返します（チェーン上でカードになったことの無い資産だけ。API.md）。
- **画像のアップロード**: card.mona.jp 互換の `POST /api/upload_image`（任意、`MB_MONACARD_UPLOAD`）。ピン留めはカードがチェーンに載ってから。
- **IPFS**: モナカードの画像と `ipfs://` の拡張情報をこのノードの kubo にピン留めし、`/ipfs/<cid>`（チェーン上の CID だけ）と縮小画像 `/thumb/<cid>.webp` で返します（`MB_IPFS`）。
- **API v2 の proxy**（`/v2/*`、キャッシュ付き）と **Esplora 形式**（`/esplora/*`）。
- **Web UI**（`/ui/`）: 鍵を扱わない確認用の画面と API コンソール。

## 8. 運用者向けの違い

- プロセスは `index`・`addrindex`・`serve` の 3 つ（MongoDB・Redis・indexd は不要）。起動の順番は自由です。
- 設定は環境変数だけ（`.env` は読みません）。
- リバースプロキシの後ろでは `MB_TRUST_PROXY`（Caddy は `xff`、cloudflared は `cf`）を設定してください。設定しないと全員が 127.0.0.1 に見えてレート制限が効きません。
- 詳しくは DEPLOY.md。
