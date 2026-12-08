/**
 * All words shown by the UI, in one place (Japanese only for now: add another object with
 * the same keys to translate). Use t("key", { name: value }) in code and $t in templates.
 */
export const ja = {
  app: { title: "monapablock", subtitle: "Monaparty の API と市場データ" },
  nav: {
    home: "トップ",
    markets: "マーケット",
    cards: "モナカード",
    tx: "tx を読む",
    console: "API コンソール",
    search: "アドレス・資産・txid・A/B で検索",
    go: "開く",
  },
  state: {
    loading: "読み込み中…",
    empty: "データがありません",
    retry: "再読み込み",
    more: "さらに表示",
  },
  error: {
    network: "サーバーに接続できません（ネットワーク、または CORS の設定を確認してください）。",
    timeout: "応答がありません（時間切れ）。",
    http429: "リクエストが多すぎます。{s} 秒ほど待ってから再読み込みしてください。",
    http525: "サーバーがまだブロックの取り込みに追いついていません。しばらく待ってください。",
    http502: "上流（counterparty-core・Monacoin Core）に接続できません。",
    http404: "見つかりません。",
    http: "HTTP {status} が返りました。",
    rpc32601: "そのメソッドはありません。",
    rpc32602: "パラメータが正しくありません。",
    rpc: "メソッドがエラーを返しました。",
    parse: "応答が JSON ではありません。",
    input: "入力が正しくありません。",
    detail: "詳細",
    code: "コード",
  },
  req: {
    title: "この画面の通信",
    copy: "curl をコピー",
    copied: "コピーしました",
    none: "まだ通信していません",
  },
  home: {
    status: "サーバーの状態",
    caughtUp: "追いついています",
    notCaughtUp: "追いついていません",
    core: "counterparty-core",
    tip: "monapablock の先端",
    blocks: "最近のブロック",
    messages: "最近のメッセージ",
    network: "ネットワーク",
  },
  markets: {
    title: "マーケット",
    quote: "相手の資産",
    all: "すべて",
    pair: "ペア",
    price: "価格",
    change: "24h",
    volume: "出来高",
    supply: "供給量",
    cap: "時価総額",
  },
  market: {
    chart: "価格（1 時間ごとの終値）",
    bids: "買い注文",
    asks: "売り注文",
    trades: "最近の約定",
    price: "価格",
    amount: "数量",
    total: "合計",
    type: "種類",
    time: "時刻",
    noTrades: "約定がありません",
    days: "期間",
  },
  asset: {
    info: "資産の情報",
    issuer: "発行者",
    owner: "所有者",
    supply: "発行量",
    divisible: "分割",
    locked: "ロック",
    description: "説明文",
    flags: "フラグ",
    card: "モナカード",
    cardName: "カード名",
    cardOwner: "作者",
    cardTag: "タグ",
    pin: "このノードのピン留め",
    history: "発行の履歴",
    holders: "保有者",
    extinfo: "拡張情報",
    notFound: "その資産はありません",
    yes: "はい",
    no: "いいえ",
  },
  address: {
    balances: "残高",
    mona: "MONA の残高",
    txs: "取引",
    asset: "資産",
    quantity: "数量",
  },
  cards: {
    title: "モナカード",
    keyword: "キーワード",
    tag: "タグ",
    owner: "作者",
    filter: "検索",
    clear: "解除",
    found: "{n} 枚見つかりました",
    latest: "最新の {n} 枚（全 {total} 枚）",
    searchHint: "それより前のカードはキーワード・タグ・作者で検索してください",
    noImage: "画像の表示は設定されていません（MB_UI_IPFS_GATEWAY）",
  },
  tx: {
    title: "トランザクションを読む",
    help: "txid（64 桁の 16 進）、署名済みの生のトランザクション（16 進）、またはメッセージのデータ部（16 進）を入力します。読み取りは counterparty-core が行います（TxParser の代わり）。",
    input: "txid・生の tx・データ",
    as: "種類",
    auto: "自動",
    asTx: "txid",
    asRaw: "生の tx",
    asData: "データ部",
    read: "読む",
    summary: "概要",
    message: "メッセージ",
    events: "台帳での結果",
    noMessage: "Monaparty のメッセージではありません",
    source: "送信元",
    destination: "宛先",
    fee: "手数料",
    btc: "MONA の送金",
    raw: "応答の全体",
  },
  console: {
    title: "API コンソール",
    rpc: "JSON-RPC",
    v2: "API v2",
    method: "メソッド",
    params: "params（JSON）",
    path: "パス",
    query: "クエリ（key=value&…）",
    send: "送信",
    result: "応答",
    badJson: "params が JSON ではありません",
    arg: "引数",
    default: "既定値",
    required: "必須",
  },
};

let current = ja;

/**
 * @param {string} key  "group.name"
 * @param {Record<string, unknown>} [vars]
 */
export function t(key, vars = {}) {
  const [group, name] = key.split(".");
  const s = current[group]?.[name] ?? key;
  return s.replace(/\{(\w+)\}/g, (_m, k) => String(vars[k] ?? ""));
}

export function setMessages(messages) {
  current = messages;
}
