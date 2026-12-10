# 負荷試験: counterblock（v9）と monapablock（v11）の比較

2026-12-09〜10 に実施した負荷試験の報告。旧構成（Monaparty v9: counterparty-server v9 ＋ counterblock）と新構成（Monaparty v11: counterparty-core v11 ＋ monapablock）を、**同じ機械・同じ要求の一覧**で比べた。

## 1. 結論

| 項目 | 旧（v9＋counterblock） | 新（v11＋monapablock） |
|---|---|---|
| 混合の要求の上限（崩れない速さ） | 毎秒 10（毎秒 20 で 54% がエラー） | **毎秒 40**（毎秒 80 で待ち時間が大きく伸び、160 で 14% がエラー） |
| 上限の 0.6 倍で 45 分 | 毎秒 6: エラー 0.7%、p95 2.5 秒、p99 8.8 秒 | **毎秒 24**: エラー 0.06%、p95 1.0 秒、p99 6.1 秒 |
| 同じ毎秒 6 で 45 分 | エラー 0.7%、p95 2.5 秒、p99 8.8 秒 | エラー 0.05%、**p95 0.37 秒**、p99 5.1 秒 |
| 上限の 2 倍を 30 秒 → 回復の 5 分 | 回復中の p99 **26 秒**（後を引く） | 回復中の p99 7.1 秒（後を引かない） |
| 1 種類の要求の頭打ち（残高 `get_normalized_balances`） | 毎秒 約 35 | 毎秒 309（まだ伸びる） |
| 同（アドレス情報 `get_chain_address_info`） | 毎秒 66（最大 57 秒） | 毎秒 641 |
| 同（市場一覧 `get_markets_list`） | 毎秒 約 15、50 接続で 98% 時間切れ | 毎秒 約 125、100 接続でもエラー 0 |
| 崩れるときに詰まる所 | counterblock（1 コアで 100%）→ counterparty-server v9 が応答しない → `525` の連鎖 | counterparty-core v11 の API（最大 9.5 コア）→ core への要求の時間切れ → monapablock の `525` |
| メモリ（API の一式、Monacoin Core は除く） | 約 8〜9 GB | 無負荷 約 1.2 GB、毎秒 24 の最大 約 2.4 GB |

- 新構成は、旧構成の約 4 倍の負荷に耐え、同じ負荷では待ち時間が短く、急増の後も遅い応答が残らない。メモリは 4 分の 1〜7 分の 1。
- 新構成の上限を決めているのは counterparty-core v11 の API。monapablock 側は毎秒 24 で平均 0.47 コア・最大 1.9 コアだった。
- 新構成で遅いのは `get_last_n_messages`（5 秒前後かかる回が混じる）と、混んだときの `get_market_details`・`get_markets_list`。どれも core への問い合わせが重いもの（7 章）。

## 2. 環境

| 役割 | 内容 |
|---|---|
| サーバー | 約 12 論理 CPU、メモリ 30 GB、Ubuntu。Monacoin Core（mainnet）を旧・新で共有。前段に Caddy（HTTPS、正規の証明書） |
| 旧構成 | federatednode の Docker 一式（counterparty-server v9、counterblock、indexd、MongoDB、Redis）。v1 API は counterblock の `proxy_to_counterpartyd` 経由で呼ぶ（ウォレットと同じ経路） |
| 新構成 | counterparty-core v11（Docker、`--electrs-url` で monapablock の Esplora を UTXO の取得に使う、API は waitress 10 スレッド）、monapablock（`serve`〔ワーカー 2〕・`index`・`addrindex`、`MB_IPFS=false`） |
| 負荷の発生元 | 別の場所の VPS（3 vCPU）からインターネット越し。回線の往復 約 0.13 秒（以下の待ち時間はこれを含む） |

- 旧と新は**同時に動かさず交互に**測った（測っていない側は止めた）。どちらも追いついた状態で測った。
- monapablock のレート制限から負荷の発生元を除外した（counterblock にはレート制限が無いので条件を揃えるため）。
- 道具: `scripts/loadtest.ts`（負荷の発生と集計）、`scripts/sysmon.sh`（サーバーのプロセスごとの CPU・メモリ）。使い方は 8 章。

## 3. 測ったもの

### 3-1. 要求の種類

| ID | 旧 | 新 |
|---|---|---|
| R1〜R12 | counterblock の JSON-RPC: `is_ready`、`get_normalized_balances`、`get_chain_address_info`、`get_assets_info`、`get_asset_history`、`get_balance_history`、`get_order_book_buysell`、`get_market_details`、`get_markets_list`、`get_market_trades`、`get_raw_transactions`、`get_last_n_messages` | 同じメソッドを monapablock で |
| V1 | v1 `get_balances` | `/v2/addresses/<a>/balances` |
| V2 | v1 `get_asset_info` | `/v2/assets/<a>` |
| V3 | v1 `get_running_info` | `/v2/` |
| V4 | v1 `get_unspent_txouts`（indexd） | `/esplora/address/<a>/utxo`（monapablock） |
| V5 | v1 `get_orders` | `/v2/orders/<a>/<b>` |
| V6 | v1 `unpack`（send） | `/v2/transactions/unpack` |
| V7・V8 | v1 `create_send`・`create_order` | `/v2/addresses/<a>/compose/send`・`/compose/order` |

- 要求の引数（アドレス 200、資産 200、取引のあるペア 50、send 50、compose 用のアドレス 19）は新の API から作り、旧・新で同じ一覧を使った。cold は一覧を順に回し、warm は同じ要求を繰り返す。
- compose は tx を作るだけ（署名・送信はしない）。
- 混合（段 4・5）の配分は、アクセスの記録が無いので**仮定**: ウォレット的な要求 50%、エクスプローラー的 30%、市場 20%。

### 3-2. 段

| 段 | 内容 |
|---|---|
| 2 応答時間 | 全種類、cold・warm、各 50 回を 1 本ずつ・1 秒おき |
| 3 段階負荷 | 主な 8 種類を 1 種類ずつ、同時接続 1→5→10→20→50→100、各 60 秒 |
| 上限探し | 混合を一定の速さで 2 分ずつ |
| 4 長時間 | 混合を上限の 0.6 倍で 45 分 |
| 5 急増 | 上限の 2 倍を 30 秒、その後 0.6 倍で 5 分 |

旧・新とも段 4・5 は同じ速さ（毎秒 6、急増 20）で流し、新は自分の上限に合わせた速さ（毎秒 24、急増 80）でも流した。

## 4. 結果

### 4-1. 段 2（1 本ずつの応答時間、p50 cold／warm）

| 要求 | 旧 | 新 |
|---|---|---|
| R2 残高 | 272／352 ms | 176／143 ms |
| R3 アドレス情報 | 228／428 ms | 140／137 ms |
| R9 市場一覧 | 355／367 ms | 285／327 ms |
| R11 生の取引 | 2,927／4,287 ms | 689／514 ms |
| R12 最近のメッセージ | 1,154／820 ms | 384／375 ms（cold の p95 5.3 秒・p99 19 秒） |
| その他 | 128〜234 ms | 133〜178 ms |

- 1 本ずつなら、どちらもほとんどが回線の往復（約 0.13 秒）に近い。差が出るのは重い要求。
- 応答の大きさが違う: R3 は旧が全履歴（最大 180 KB）、新は直近 50 件（4〜8 KB）。V1 は旧が全資産（最大 107 KB）、新は既定の 100 件（4〜14 KB）。

### 4-2. 段 3（1 種類ずつの頭打ち）

| 要求 | 旧 | 新 |
|---|---|---|
| R2 | 約 35／秒（100 接続で p95 9.6 秒） | 309／秒（p95 0.6 秒） |
| R3 | 66／秒（最大 57 秒） | 641／秒（p95 0.2 秒） |
| R8 | 355／秒 | 405／秒 |
| R9 | 約 15／秒、50 接続で 98% 時間切れ | 約 125／秒、エラー 0 |
| V1・V4・V6 | 465〜630／秒 | 434〜655／秒 |
| V7 compose | 671／秒 | 165／秒（p95 0.7〜1.0 秒） |
| エラー | `525` が全種類で散発 | 0 |

- 旧は R2・R9 で counterblock が 1 コアの 100% に張り付いた。Python の 1 プロセスなので、コアが空いていても伸びない。
- V1・V4・V6 は旧・新ともキャッシュ（旧は Redis、新は monapablock のブロックごとのキャッシュ）に当たるので近い値になる。
- V7 の旧の値は、counterblock が同じ引数の compose の結果をキャッシュから返しているため（counterparty-server v9 の CPU はほぼ 0）。新は毎回 tx を組み立てる。実際のウォレットは同じ compose を繰り返さないので、新の値の方が実際に近い。毎秒 165 は運用に十分。
- 新の V4・V6 の 100 接続は、負荷の発生元の CPU が 80% 前後に達しており、サーバーの上限はさらに上の可能性がある。

### 4-3. 混合の上限探し（各 2 分）

| 速さ | 旧 | 新 |
|---|---|---|
| 毎秒 10 | エラー 0.3%、p95 3.8 秒（市場一覧は p95 37 秒） | ― |
| 毎秒 20 | **エラー 54%**（ほとんどが `525 Server is not caught up`） | ― |
| 毎秒 40 | エラー 10%（counterparty-server v9 が応答しなくなる） | エラー 0.02%、p95 3.7 秒 |
| 毎秒 80 | ― | エラー 0.7%、p95 17 秒（返るが遅い） |
| 毎秒 160 | ― | **エラー 14%**（core への要求の時間切れ、`502`、`525`） |

- 旧の上限は毎秒 10、新は毎秒 40 とした。
- 旧が毎秒 20 で崩れるのは、counterblock が裏で counterparty-server v9 に状態を問い合わせていて、その返事が遅れると自分を「追いついていない」と判断し、全部の要求を `525` で断るため。新も毎秒 160 で同じ形で崩れる（monapablock が core から状態を取れなくなる）。起きる速さは 8 倍以上違う。
- 新で core を通らない V4（monapablock の Esplora）は、毎秒 160 でもエラー 0・p95 0.7 秒だった。

### 4-4. 段 4・5（長時間と急増）

| | 旧 毎秒 6 | 新 毎秒 6 | 新 毎秒 24 |
|---|---|---|---|
| 45 分のエラー | 0.7% | 0.05% | 0.06% |
| p50／p95／p99 | 0.14／2.5／8.8 秒 | 0.13／0.37／5.1 秒 | 0.13／1.0／6.1 秒 |
| 遅い要求 | 市場一覧 p95 33 秒、資産 p95 8.1 秒 | 最近のメッセージ p95 5.4 秒 | 最近のメッセージ p95 7.2 秒、市場一覧・詳細 p99 13 秒 |
| 急増（旧 20・新 20・新 80）の 30 秒 | エラー 0、p95 1.5 秒 | エラー 0、p95 0.37 秒 | エラー 0、p95 6.9 秒 |
| その後の回復 5 分の p99 | **26 秒** | 0.59 秒 | 7.1 秒 |

- どの組み合わせも 45 分の間に悪くなっていく様子は無かった（CPU・メモリとも 5 分ごとに見て横ばい）。
- 旧は急増の後しばらく遅い応答が残る。新は残らない。

### 4-5. サーバーの資源

| | 旧 毎秒 6 | 新 毎秒 24 |
|---|---|---|
| CPU（1 コア＝100%、平均／最大） | MongoDB 86%／472%、counterparty-server v9 30%／323%、counterblock 12%／114%、indexd 5%／189% | counterparty-core v11 121%／783%、monapablock 47%／193%（ほぼ serve のワーカー 2 つ） |
| メモリ | counterparty-server v9 2.8〜3.7 GB、Redis 0.6→2.1 GB、indexd 0.8〜1.7 GB、MongoDB 1.3 GB、counterblock 0.4〜1.2 GB | counterparty-core v11 0.41〜0.45 GB、monapablock 0.73〜1.9 GB（ワーカーの分が GC で上下する） |
| サーバー全体の CPU（約 12 CPU） | 平均 15%、最大 52% | 平均 19%、最大 75% |

## 5. 試験の途中で分かった旧構成の問題

- **indexd が落ちる**: 履歴の非常に多いアドレスへの `get_chain_address_info` 1 回で、indexd が約 700 MB の応答を組み立てようとしてメモリ不足で強制終了した。新構成は同じアドレスで 0.13 秒（履歴を直近 50 件に絞る）。計測ではこのアドレスを一覧から外した。
- **v1 の `get_tx_info` が壊れている**: 引数の受け渡しの誤りで常に失敗する。比較には `unpack` を使った。
- **v1 の `unpack` は send と enhanced send しか解読しない**: 他の種類は `unsupported message type`。比較は send に限った。
- **`get_asset_history` は XMP で `'_change_type'` のエラー**: 旧・新とも同じ（monapablock は v9 の振る舞いを再現している）。
- compose 用のアドレスの 1 つは、送る資産をもう持っていなかったため旧・新とも `insufficient funds` になった（資産の残高不足も同じ文言で返る）。計測ではこのアドレスを compose の一覧から外した。

## 6. 制約

- 測ったのは 1 回（1 セット）だけ。時間帯を変えた繰り返しはしていない。差が大きいので結論は変わらないと見るが、細かい値には回線の揺れが含まれる。
- 混合の配分は仮定（アクセスの記録が無い）。
- monapablock の serve のワーカーは 2 で測った（本番の想定は 4）。新構成の上限は core が先に来るので影響は小さいが、毎秒 24 でワーカーは最大ほぼ 1 コアずつ使っていた。
- 新構成の段 2〜5 と上限探しの間、`sysmon.sh` が monapablock のプロセスを記録できていなかった（Node 24 以降はプロセス名が `node` でないため。直した後の毎秒 24 の計測で直接記録した）。その間の monapablock の CPU は、サーバー全体の CPU から記録できたプロセスの分を引いて推定した。
- 1 種類ずつの段 3 では、キャッシュに当たる要求（旧の Redis、新のブロックごとのキャッシュ）が多い。

## 7. 新構成の改善点

1. **`get_last_n_messages`**: 要求のたびに core に多数のイベント名で絞った問い合わせをしており、5 秒前後かかる回が混じる。index で直近のメッセージを手元に持ち、core に問い合わせないようにする。
2. **`get_market_details`・`get_markets_list`**: ブロックごとに全約定を core から取って集計しており、ワーカーごとに取りに行く。index で約定を手元に持って集計し、ワーカー間で共有する。大きな応答（約 160 KB）は直列化した文字列もキャッシュする。
3. **core が遅いときの `525`**: core から状態を取れないと、手元だけで答えられる要求まで `525` で断る。最後に取れた状態を一定時間使い、core に頼る要求だけを `502`／`504` にする。
4. **`get_raw_transactions`**: 履歴の非常に多いアドレスで 60 秒を超える。辿るページ数・時間に上限を設ける。
5. **運用**: serve のワーカーは 4 を勧める。`MB_RATE_LIMIT_EXEMPT` を書くと既定（127.0.0.1 系）が置き換わり、core から `/esplora/` への要求が制限されるので、127.0.0.1 系を必ず残す。

## 8. 再現の手順

負荷の発生元（monapablock のリポジトリで。Node 22.18 以上、`npm ci` は不要）:

```
node scripts/loadtest.ts init        # loadtest-out/config.json を作る（old.rpc に counterblock、new.base に monapablock）
node scripts/loadtest.ts prepare     # 新の API から要求の一覧を作る（loadtest-out/data.json）
node scripts/loadtest.ts check       # 全種類を 1 回ずつ。--each で一覧の全件
node scripts/loadtest.ts run --target old --stage latency
node scripts/loadtest.ts run --target old --stage step
node scripts/loadtest.ts run --target old --stage soak --rps 10 --duration 120   # 上限探し
node scripts/loadtest.ts run --target old --stage soak --rps 6                   # 45 分
node scripts/loadtest.ts run --target old --stage spike --rps 20 --base-rps 6
```

- 新は `--target new`。結果は `loadtest-out/<日時>_<old|new>_<段>/` の `report.txt`・`report.json`・`requests.csv`・`cpu.csv`（発生元の CPU。80% を超えた値は発生元の限界）・`blocks.csv`。
- `config.json` の `excludeAddresses`（一覧から外すアドレス）・`excludeCompose`（compose の送り元から外すアドレス）・`v1ComposeExtra`／`v2ComposeQuery`（compose に足す引数。既定で `disable_utxo_locks`）。
- monapablock は `MB_TRUST_PROXY=true`、`MB_RATE_LIMIT_EXEMPT=127.0.0.1,::1,::ffff:127.0.0.1,<発生元>`。`check` で `RATE-LIMITED` と出たら除外が効いていない。

サーバー（計測の間、別の端末で）:

```
bash scripts/sysmon.sh start <出力先> 5
bash scripts/sysmon.sh stop <出力先>
```

`system.csv`（全体の CPU・メモリ・swap・ディスク）、`procs.csv`（プロセスごとの CPU・RSS と役割）、`docker.csv`（docker stats）。コンテナのメモリは `docker.csv` の値を使う（`procs.csv` を足すと fork した子プロセスの共有ページを二重に数える）。
