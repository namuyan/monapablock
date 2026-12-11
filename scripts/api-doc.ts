/**
 * Writes the JSON-RPC method reference of docs/API.md (between the `rpc-methods` markers)
 * from ui/lib/rpc-methods.js, grouped like src/api/methods/. test/docs.test.ts checks that
 * the section is up to date.
 *
 *   node scripts/api-doc.ts          # rewrite docs/API.md
 *   npx biome check --write docs     # then format the tables
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assetMethods } from "../src/api/methods/assets.ts";
import { chainMethods } from "../src/api/methods/chain.ts";
import { dexMethods } from "../src/api/methods/dex.ts";
import { DEPRECATED_METHODS } from "../src/api/methods/index.ts";
import { ledgerMethods } from "../src/api/methods/ledger.ts";
import { marketMethods } from "../src/api/methods/markets.ts";
import { messageMethods } from "../src/api/methods/messages.ts";
import { monacardMethods } from "../src/api/methods/monacard.ts";
import { RPC_METHODS } from "../ui/lib/rpc-methods.js";

export const BEGIN = "<!-- rpc-methods:begin (node scripts/api-doc.ts) -->";
export const END = "<!-- rpc-methods:end -->";
export const API_MD = fileURLToPath(new URL("../docs/API.md", import.meta.url));

interface Arg {
  name: string;
  type: string;
  required?: boolean;
  default?: string;
  description?: string;
}
interface Method {
  description: string;
  args: Arg[];
}

const METHODS = RPC_METHODS as Record<string, Method>;

const GROUPS: [string, Record<string, unknown> | null][] = [
  ["基本", null], // is_ready, proxy_to_counterpartyd (methods/index.ts)
  ["チェーン（Monacoin Core・addrindex）", chainMethods],
  ["残高・burn・ディスペンサー", ledgerMethods],
  ["資産・統計", assetMethods],
  ["DEX", dexMethods],
  ["マーケット（集計）", marketMethods],
  ["メッセージ", messageMethods],
  ["モナカード（monapablock 独自）", monacardMethods],
];

const cell = (s: string | undefined) => (s ?? "").replaceAll("|", "\\|");

function renderMethod(name: string, m: Method): string {
  const lines = [`#### \`${name}\``, "", m.description, ""];
  if (m.args.length === 0) {
    lines.push("引数なし。", "");
    return lines.join("\n");
  }
  lines.push("| 引数 | 型 | 必須 | 既定値 | 説明 |", "| --- | --- | --- | --- | --- |");
  for (const a of m.args) {
    lines.push(
      `| \`${a.name}\` | ${cell(a.type)} | ${a.required ? "○" : ""} | ${cell(a.default)} | ${cell(a.description)} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

/** The generated section (without the markers). */
export function renderMethods(): string {
  const grouped = new Set<string>();
  for (const [, g] of GROUPS) for (const k of Object.keys(g ?? {})) grouped.add(k);
  const out: string[] = [];
  for (const [title, g] of GROUPS) {
    const names = Object.keys(METHODS).filter((n) =>
      g === null ? !grouped.has(n) : Object.hasOwn(g, n),
    );
    if (names.length === 0) continue;
    out.push(`### ${title}`, "");
    for (const n of names) out.push(renderMethod(n, METHODS[n] as Method));
  }
  out.push(
    "### 廃止したメソッド",
    "",
    "次の 15 メソッドは counterblock にありましたが、monapablock では呼ぶと `Server error`（`… is not available in monapablock (removed); see MIGRATION.md`）を返します。",
    "",
    DEPRECATED_METHODS.map((n) => `\`${n}\``).join("、"),
    "",
  );
  return out.join("\n");
}

export function replaceSection(doc: string, section: string): string {
  const b = doc.indexOf(BEGIN);
  const e = doc.indexOf(END);
  if (b < 0 || e < b) throw new Error(`markers not found in ${API_MD}`);
  return `${doc.slice(0, b + BEGIN.length)}\n\n${section}\n${doc.slice(e)}`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  writeFileSync(API_MD, replaceSection(readFileSync(API_MD, "utf8"), renderMethods()));
  console.log(`wrote ${API_MD}; run npx biome check --write docs`);
}
