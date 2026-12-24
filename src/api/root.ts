import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import { isIsolated, peerCount } from "./health.ts";
import type { GuardState } from "./v9-guard.ts";

/**
 * GET /: a plain HTML page (no script) listing this server's APIs and features, whether each is
 * on, its CORS and its rate limit. It works with the web UI turned off too.
 */

export interface Feature {
  id: string;
  path: string;
  /** what it is (Japanese, like the UI) */
  label: string;
  enabled: boolean;
  /** Access-Control-Allow-Origin sent, or null (other sites' scripts cannot read it) */
  cors: string | null;
  /** requests per IP per 30 seconds, or null (not limited) */
  rateLimit: number | null;
  /** why it is off for now (shown with 無効) */
  waiting?: string;
  /** a limit that is not per 30 seconds (shown instead of rateLimit) */
  limitText?: string;
}

export function features(ctx: ApiContext): Feature[] {
  const c = ctx.config;
  const limit = (n: number) => (n > 0 ? n : null);
  const rpc = c.rpcPaths[0] ?? "/api/";
  const cors = c.corsAllowOrigin;
  const indexed = ctx.db !== null;
  const waiting = indexed ? undefined : "index の DB 待ち";
  return [
    {
      id: "rpc",
      path: `${rpc} (POST)`,
      label: "JSON-RPC 2.0（counterblock 互換のメソッド）",
      enabled: indexed,
      cors,
      rateLimit: limit(c.cbRateLimit),
      waiting,
    },
    {
      id: "status",
      path: `${rpc} (GET)`,
      label: "サーバーの状態（JSON）",
      enabled: indexed,
      cors,
      rateLimit: limit(c.cbRateLimit),
      waiting,
    },
    {
      id: "v1",
      path: `${rpc} proxy_to_counterpartyd`,
      label: "counterparty-core の API v1 への中継",
      enabled: c.coreRpcUrl !== null && indexed,
      cors,
      rateLimit: limit(c.cbRateLimit),
    },
    {
      id: "v2",
      path: "/v2/",
      label: "counterparty-core の API v2 の中継",
      enabled: c.v2Proxy,
      cors,
      rateLimit: limit(c.rateLimit),
    },
    {
      id: "esplora",
      path: "/esplora/address/<address>/…",
      label: "Esplora 形式のアドレスの UTXO・取引（addrindex）",
      enabled: ctx.addr.get() !== null,
      cors: c.esploraCrossSite ? "*" : null,
      rateLimit: limit(c.rateLimit),
    },
    {
      id: "ipfs",
      path: "/ipfs/<cid>",
      label: "IPFS の中身（モナカードの原寸の画像など。チェーン上の CID だけ）",
      enabled: c.ipfsProxy,
      cors: c.ipfsProxyCrossSite ? "*" : null,
      rateLimit: limit(c.ipfsRateLimit),
    },
    {
      id: "thumb",
      path: "/thumb/<cid>.webp",
      label: "モナカードの縮小画像（WebP）",
      enabled: c.thumbs,
      cors: c.thumbCrossSite ? "*" : null,
      rateLimit: limit(c.thumbRateLimit),
    },
    {
      id: "upload",
      path: "/api/upload_image (POST)",
      label:
        "モナカード 2.0 の画像のアップロード（card.mona.jp 互換。ピン留めはカードがチェーンに載ってから）",
      enabled: c.monacardUpload,
      cors,
      rateLimit: null,
      limitText: c.uploadRateLimit > 0 ? `${c.uploadRateLimit} 回／1 時間` : undefined,
    },
    {
      id: "healthz",
      path: "/healthz",
      label: "死活監視（200／503）",
      enabled: true,
      cors: null,
      rateLimit: null,
    },
    { id: "ui", path: "/ui/", label: "Web UI", enabled: c.ui, cors: null, rateLimit: null },
  ];
}

const ESC: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ESC[ch] ?? ch);

const GUARD_TEXT: Record<GuardState["status"], string> = {
  checking: "確認待ち",
  ok: "一致",
  lagging: "v9 が遅れている",
  behind: "このサーバーが v9 より遅れている",
  core_unreachable: "counterparty-core に届かない",
  unreachable: "v9 に届かない",
  mismatch: "台帳が v9 と違う",
};

/** The v9 reference check (MB_V9_URL) in one paragraph, or "" when it is off. */
export function guardHtml(ctx: ApiContext): string {
  if (!ctx.v9Guard) return "";
  const s = ctx.v9Guard.get();
  if (!s) return '<p>v9 との台帳の照合: 有効（<span class="off">確認待ち</span>）</p>';
  const cls = s.status === "ok" ? "on" : "off";
  const stopped = s.blocking ? "。台帳を使う API を止めています" : "";
  const heights = s.status === "behind" ? `（v9 ${s.v9Height}、このサーバー ${s.v11Height}）` : "";
  const matched =
    s.matchedHeight === null ? "" : `（一致を確かめた最後のブロック ${s.matchedHeight}）`;
  return `<p>v9 との台帳の照合: 有効（<span class="${cls}">${GUARD_TEXT[s.status]}${stopped}</span>）${heights}${matched}</p>`;
}

/** Monacoin Core's connections, or "" when they are not known. */
export function peersHtml(ctx: ApiContext): string {
  const n = peerCount(ctx);
  if (n === null) return "";
  const text = isIsolated(ctx)
    ? `<span class="off">${n}（ネットワークから切り離されています。取引の送信を止めています）</span>`
    : `<span class="on">${n}</span>`;
  return `<p>Monacoin Core の接続数: ${text}</p>`;
}

export function rootHtml(ctx: ApiContext): string {
  const rows = features(ctx)
    .map((f) => {
      const path = f.enabled && f.id === "ui" ? `<a href="/ui/">${esc(f.path)}</a>` : esc(f.path);
      return `<tr><td><code>${path}</code></td><td>${esc(f.label)}</td>
<td class="${f.enabled ? "on" : "off"}">${f.enabled ? "有効" : f.waiting ? `無効（${esc(f.waiting)}）` : "無効"}</td>
<td><code>${f.cors === null ? "なし" : esc(f.cors)}</code></td>
<td>${f.limitText !== undefined ? esc(f.limitText) : f.rateLimit === null ? "なし" : `${f.rateLimit} 回／30 秒`}</td></tr>`;
    })
    .join("\n");
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>monapablock</title>
<style>
body { font: 15px/1.6 system-ui, sans-serif; margin: 2rem auto; max-width: 60rem; padding: 0 1rem; color: #222; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 0.35rem 0.6rem; border-bottom: 1px solid #ddd; vertical-align: top; }
th { font-size: 0.85rem; color: #666; }
code { font-size: 0.85rem; }
.on { color: #18794e; white-space: nowrap; }
.off { color: #a35200; white-space: nowrap; }
td:last-child { white-space: nowrap; }
.muted { color: #666; font-size: 0.85rem; }
</style>
</head>
<body>
<h1>monapablock</h1>
<p>Monaparty の API サーバー（${esc(ctx.config.network)}・${esc(ctx.version)}）</p>
<h2>API と機能</h2>
<table>
<thead><tr><th>パス</th><th>内容</th><th>状態</th><th>CORS</th><th>回数の制限（IP ごと）</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
${guardHtml(ctx)}
${peersHtml(ctx)}
<p class="muted">CORS が「なし」のものは、他のサイトのスクリプトからは読めません（サーバー間や同じサイトからは使えます）。</p>
<p class="muted">ソースコード: <a href="https://github.com/namuyan/monapablock">github.com/namuyan/monapablock</a>（MIT）</p>
</body>
</html>
`;
}

export function registerRoot(app: FastifyInstance, ctx: ApiContext): void {
  app.get("/", (_req, reply) =>
    reply
      .type("text/html; charset=utf-8")
      .header("Cache-Control", "no-cache")
      .header(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      )
      .send(rootHtml(ctx)),
  );
}
