/**
 * The counterblock-compatible JSON-RPC methods served by monapablock, with their parameters,
 * for the API console (and anyone reusing this UI). Names, order and `required` must match
 * the server's method table (test/ui.test.ts checks it); descriptions are in Japanese like
 * the rest of the UI. Times are UNIX seconds; quantities are integers (1e-8 for divisible).
 *
 * { method: { description, args: [{ name, type, required, default, description }] } }
 */

const TS = "int（UNIX 秒）";
const ASSETS = "list[str]";
const ADDRS = "list[str]";

const pair = (a = "asset1", b = "asset2") => [
  {
    name: a,
    type: "str",
    required: true,
    description: "資産名（順不同。base・quote は優先順で決まる）",
  },
  { name: b, type: "str", required: true, description: "もう一方の資産名" },
];

export const RPC_METHODS = {
  is_ready: { description: "サーバーが追いついているか、先端の高さなど", args: [] },
  proxy_to_counterpartyd: {
    description: "core の API v1 へそのまま転送（MB_CORE_RPC_URL を設定したときだけ）",
    args: [
      { name: "method", type: "str", required: false, description: "v1 のメソッド名" },
      {
        name: "params",
        type: "dict | list",
        required: false,
        default: "[]",
        description: "v1 の引数",
      },
    ],
  },
  get_chain_block_height: { description: "Monacoin Core の高さ（core から）", args: [] },
  get_insight_block_info: {
    description: "未対応（insight は無い。エラーを返す）",
    args: [{ name: "block_hash", type: "str", required: true, description: "ブロックのハッシュ" }],
  },
  get_chain_address_info: {
    description:
      "アドレスの MONA の残高・UTXO・直近の取引（addrindex。未承認は mempool の写しから）",
    args: [
      { name: "addresses", type: ADDRS, required: true, description: "アドレスのリスト" },
      {
        name: "with_uxtos",
        type: "bool",
        required: false,
        default: "true",
        description: "UTXO を含める（綴りは v9 のまま）",
      },
      {
        name: "with_last_txn_hashes",
        type: "bool",
        required: false,
        default: "true",
        description: "直近の取引（mempool の取引の後に承認済みを最大 50 件、新しい順）を含める",
      },
    ],
  },
  get_optimal_fee_per_kb: { description: "推奨の手数料（1 KB あたり）", args: [] },
  get_chain_txns_status: {
    description: "取引の承認数・ブロック",
    args: [{ name: "txn_hashes", type: "list[str]", required: true, description: "txid のリスト" }],
  },
  get_pubkey_for_address: {
    description: "アドレスの公開鍵（一度でも支払ったアドレスだけ）",
    args: [{ name: "address", type: "str", required: true, description: "アドレス" }],
  },
  get_script_pub_key: {
    description: "出力の scriptPubKey",
    args: [
      { name: "tx_hash", type: "str", required: true, description: "txid" },
      { name: "vout_index", type: "int", required: true, description: "出力の番号" },
    ],
  },
  broadcast_tx: {
    description: "署名済みの取引をブロードキャスト",
    args: [
      {
        name: "signed_tx_hex",
        type: "str",
        required: true,
        description: "署名済みの取引（16 進）",
      },
    ],
  },
  get_normalized_balances: {
    description: "アドレスの全資産の残高（小数に直した値も）",
    args: [{ name: "addresses", type: ADDRS, required: true, description: "アドレスのリスト" }],
  },
  get_escrowed_balances: {
    description: "注文・ディスペンサーに預けている数量",
    args: [{ name: "addresses", type: ADDRS, required: true, description: "アドレスのリスト" }],
  },
  get_burns: {
    description: "burn の一覧",
    args: [
      { name: "address", type: "str", required: false, description: "アドレスで絞る" },
      { name: "block", type: "int", required: false, description: "ブロックで絞る" },
      {
        name: "offset",
        type: "int",
        required: false,
        default: "0",
        description: "先頭から飛ばす件数",
      },
      {
        name: "limit",
        type: "int",
        required: false,
        default: "500",
        description: "件数（最大 500）",
      },
    ],
  },
  get_dispenses: {
    description: "ディスペンサーからの払い出しの一覧",
    args: [
      { name: "asset", type: "str", required: false, description: "資産で絞る" },
      { name: "address", type: "str", required: false, description: "受け取ったアドレスで絞る" },
      {
        name: "transaction",
        type: "str",
        required: false,
        description: "ディスペンサーの txid で絞る",
      },
      {
        name: "offset",
        type: "int",
        required: false,
        default: "0",
        description: "先頭から飛ばす件数",
      },
      {
        name: "limit",
        type: "int",
        required: false,
        default: "500",
        description: "件数（最大 500）",
      },
    ],
  },
  get_asset_extended_info: {
    description: "説明文が .json の URL の資産の拡張情報（無ければ false）",
    args: [
      { name: "asset", type: "str", required: true, description: "資産名（longname は不可）" },
    ],
  },
  get_balance_history: {
    description: "資産の残高の推移（[[ミリ秒, 残高], …]）",
    args: [
      { name: "asset", type: "str", required: true, description: "資産名" },
      { name: "addresses", type: ADDRS, required: true, description: "アドレスのリスト" },
      {
        name: "normalize",
        type: "bool",
        required: false,
        default: "true",
        description: "小数に直す",
      },
      {
        name: "start_ts",
        type: TS,
        required: false,
        default: "end_ts の 30 日前",
        description: "開始",
      },
      { name: "end_ts", type: TS, required: false, default: "今", description: "終わり" },
    ],
  },
  get_transaction_stats: {
    description: "日・種類ごとの取引の件数",
    args: [
      {
        name: "start_ts",
        type: TS,
        required: false,
        default: "end_ts の 360 日前",
        description: "開始",
      },
      { name: "end_ts", type: TS, required: false, default: "今", description: "終わり" },
    ],
  },
  get_assets_info: {
    description: "資産の情報（発行者・供給量・説明文など）",
    args: [
      {
        name: "assetsList",
        type: ASSETS,
        required: true,
        description: "資産名か longname のリスト",
      },
    ],
  },
  get_assets_names_and_longnames: { description: "全資産の名前と longname", args: [] },
  get_asset_history: {
    description: "資産の発行・移転・ロックなどの履歴",
    args: [
      { name: "asset", type: "str", required: true, description: "資産名（longname は不可）" },
      {
        name: "reverse",
        type: "bool",
        required: false,
        default: "false",
        description: "新しい順にする",
      },
    ],
  },
  get_owned_assets: {
    description: "アドレスが所有者の資産",
    args: [{ name: "addresses", type: ADDRS, required: true, description: "アドレスのリスト" }],
  },
  get_base_quote_asset: { description: "2 つの資産の base・quote", args: pair() },
  get_trade_history: {
    description: "約定の履歴（資産を省くと全ペア）",
    args: [
      { name: "asset1", type: "str", required: false, description: "資産名" },
      { name: "asset2", type: "str", required: false, description: "もう一方の資産名" },
      {
        name: "start_ts",
        type: TS,
        required: false,
        default: "end_ts の 30 日前",
        description: "開始",
      },
      { name: "end_ts", type: TS, required: false, default: "今", description: "終わり" },
      { name: "limit", type: "int", required: false, default: "50", description: "件数" },
    ],
  },
  get_market_price_history: {
    description: "ペアの 1 時間ごとの OHLC と出来高",
    args: [
      ...pair(),
      {
        name: "start_ts",
        type: TS,
        required: false,
        default: "end_ts の 180 日前",
        description: "開始",
      },
      { name: "end_ts", type: TS, required: false, default: "今", description: "終わり" },
      {
        name: "as_dict",
        type: "bool",
        required: false,
        default: "false",
        description: "配列でなく辞書で返す",
      },
    ],
  },
  get_market_trades: {
    description: "ペアの直近の約定",
    args: [
      ...pair(),
      { name: "addresses", type: ADDRS, required: false, description: "アドレスで絞る" },
      {
        name: "limit",
        type: "int",
        required: false,
        default: "50",
        description: "件数（最大 100）",
      },
    ],
  },
  get_market_orders: {
    description: "ペアの開いている注文",
    args: [
      ...pair(),
      { name: "addresses", type: ADDRS, required: false, description: "アドレスで絞る" },
      {
        name: "min_fee_provided",
        type: "float",
        required: false,
        default: "0.95",
        description: "MONA を払う側の手数料の下限（割合）",
      },
      {
        name: "max_fee_required",
        type: "float",
        required: false,
        default: "0.95",
        description: "MONA を受け取る側の手数料の上限（割合）",
      },
    ],
  },
  get_order_book_simple: {
    description: "ペアの板（買い・売り）",
    args: [
      ...pair(),
      {
        name: "min_pct_fee_provided",
        type: "float",
        required: false,
        description: "手数料の下限（割合）",
      },
      {
        name: "max_pct_fee_required",
        type: "float",
        required: false,
        description: "手数料の上限（割合）",
      },
    ],
  },
  get_order_book_buysell: {
    description: "買う資産・売る資産で見た板",
    args: [
      { name: "buy_asset", type: "str", required: true, description: "買う資産" },
      { name: "sell_asset", type: "str", required: true, description: "売る資産" },
      {
        name: "pct_fee_provided",
        type: "float",
        required: false,
        description: "払う手数料（割合）",
      },
      {
        name: "pct_fee_required",
        type: "float",
        required: false,
        description: "求める手数料（割合）",
      },
    ],
  },
  get_market_price_summary: {
    description: "ペアの価格の要約（最後の取引の時点の直近の約定の加重平均）",
    args: [
      ...pair(),
      {
        name: "with_last_trades",
        type: "int",
        required: false,
        default: "0",
        description: "直近の約定も返す件数",
      },
    ],
  },
  get_market_cap_history: {
    description: "時価総額の推移（1 時間ごと）",
    args: [
      {
        name: "start_ts",
        type: TS,
        required: false,
        default: "end_ts の 30 日前",
        description: "開始",
      },
      { name: "end_ts", type: TS, required: false, default: "今", description: "終わり" },
    ],
  },
  get_market_info: {
    description: "資産の価格・時価総額・24 時間の出来高",
    args: [{ name: "assets", type: ASSETS, required: true, description: "資産名のリスト" }],
  },
  get_market_info_leaderboard: {
    description: "時価総額の順位（XMP 建て・MONA 建て）",
    args: [{ name: "limit", type: "int", required: false, default: "100", description: "件数" }],
  },
  get_asset_pair_market_info: {
    description: "ペアの 24 時間の価格・出来高・開いている注文の数",
    args: [
      { name: "asset1", type: "str", required: false, description: "資産名（省くと全ペア）" },
      { name: "asset2", type: "str", required: false, description: "もう一方の資産名" },
      { name: "limit", type: "int", required: false, default: "50", description: "件数" },
    ],
  },
  get_markets_list: {
    description: "マーケットの一覧（相手の資産を省くと XMP 建てと XMONA 建て）",
    args: [
      {
        name: "quote_asset",
        type: "str",
        required: false,
        description: "相手（quote）の資産で絞る（例 XMP・MPYEN・MONANA）",
      },
      {
        name: "order_by",
        type: "str",
        required: false,
        description: "price・progression・supply・market_cap の大きい順",
      },
    ],
  },
  get_market_details: {
    description: "ペアの価格・板・直近の約定",
    args: [
      ...pair(),
      {
        name: "min_fee_provided",
        type: "float",
        required: false,
        default: "0.95",
        description: "MONA を払う側の手数料の下限（割合）",
      },
      {
        name: "max_fee_required",
        type: "float",
        required: false,
        default: "0.95",
        description: "MONA を受け取る側の手数料の上限（割合）",
      },
    ],
  },
  get_last_n_messages: {
    description: "直近のメッセージ（古い順）",
    args: [
      {
        name: "count",
        type: "int",
        required: false,
        default: "100",
        description: "件数（最大 1,000）",
      },
    ],
  },
  get_messagefeed_messages_by_index: {
    description: "message_index（core の event_index）を指定してメッセージを取る",
    args: [
      {
        name: "message_indexes",
        type: "list[int]",
        required: true,
        description: "番号のリスト（最大 1,000）",
      },
    ],
  },
  get_raw_transactions: {
    description: "アドレスの取引（v1 の行の形、新しい順）",
    args: [
      { name: "address", type: "str", required: true, description: "アドレス" },
      { name: "start_ts", type: TS, required: false, default: "最初", description: "開始" },
      {
        name: "end_ts",
        type: TS,
        required: false,
        default: "今",
        description: "終わり（範囲が広すぎるとエラー。MB_RAW_TX_MAX_EVENTS）",
      },
      { name: "limit", type: "int", required: false, default: "1000", description: "件数" },
    ],
  },
  get_monacard_info: {
    description: "モナカードの情報（monapablock 独自）",
    args: [
      {
        name: "assets",
        type: ASSETS,
        required: true,
        description: "資産名か longname のリスト（最大 1,000）",
      },
    ],
  },
  get_monacards: {
    description: "モナカードの一覧、新しい順（monapablock 独自）",
    args: [
      {
        name: "keyword",
        type: "str",
        required: false,
        description: "資産名・名前・説明・タグ・作者の部分一致",
      },
      { name: "tag", type: "str", required: false, description: "タグの完全一致" },
      { name: "owner", type: "str", required: false, description: "作者の完全一致" },
      {
        name: "limit",
        type: "int",
        required: false,
        default: "100",
        description: "件数（1〜1,000）",
      },
      {
        name: "offset",
        type: "int",
        required: false,
        default: "0",
        description: "先頭から飛ばす件数",
      },
    ],
  },
};
