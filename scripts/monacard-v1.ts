/**
 * Writes share/monacard-v1.json, the frozen list of Monacard 1.0 cards (src/shared/monacard-v1.ts),
 * from a card.mona.jp compatible card_detail (card.mona.jp itself, or a copy of it such as
 * mcspare.nachatdayo.com). 1.0 cards were registered on card.mona.jp, not on chain, and new 1.0
 * registrations ended in 2021, so this is run once (again only to repair the list).
 *
 *   node scripts/monacard-v1.ts [base URL] [output]
 *   node scripts/monacard-v1.ts https://mcspare.nachatdayo.com share/monacard-v1.json
 *
 * Kept: ver "1" cards with is_good_status "true" (card.mona.jp hid the others) and a CID.
 * card_detail HTML-escapes some fields (& " ' < >); they are unescaped here.
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isCid } from "../src/shared/monacard.ts";
import type { V1Card, V1File } from "../src/shared/monacard-v1.ts";

const DEFAULT_BASE = "https://mcspare.nachatdayo.com";
const DEFAULT_OUT = fileURLToPath(new URL("../share/monacard-v1.json", import.meta.url));

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&quot;": '"',
  "&#039;": "'",
  "&#39;": "'",
  "&lt;": "<",
  "&gt;": ">",
};

export function unescapeHtml(s: string): string {
  return s.replace(/&(amp|quot|#0?39|lt|gt);/g, (m) => ENTITIES[m] ?? m);
}

function text(v: unknown, escaped: boolean): string | null {
  if (v === null || v === undefined || v === "") return null;
  const s = String(v);
  return escaped ? unescapeHtml(s) : s;
}

function int(v: unknown): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** The 1.0 cards of a card_detail answer ({"details": [...]}), sorted by asset. */
export function v1FromDetails(details: Record<string, unknown>[]): V1Card[] {
  const out: V1Card[] = [];
  for (const d of details) {
    if (String(d.ver) !== "1" || String(d.is_good_status) !== "true") continue;
    const asset = text(d.asset, false);
    const cid = text(d.cid, false);
    if (asset === null || cid === null || !isCid(cid)) continue;
    out.push({
      asset,
      asset_longname: text(d.asset_longname, false),
      name: text(d.card_name, true),
      owner: text(d.owner_name, true),
      desc: text(d.add_description, true),
      tag: text(d.tag, true),
      cid,
      imgur_url: text(d.imgur_url, true),
      regist_time: int(d.regist_time),
      update_time: int(d.update_time),
    });
  }
  return out.sort((a, b) => (a.asset < b.asset ? -1 : a.asset > b.asset ? 1 : 0));
}

async function main(argv: string[]): Promise<number> {
  const base = (argv[0] ?? DEFAULT_BASE).replace(/\/+$/, "");
  const outPath = resolve(argv[1] ?? DEFAULT_OUT);
  const url = `${base}/api/card_detail?update_time=0`;
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  const body = (await res.json()) as { details?: Record<string, unknown>[] };
  if (!Array.isArray(body.details)) throw new Error(`${url}: no "details"`);
  const cards = v1FromDetails(body.details);
  const all = body.details.filter((d) => String(d.ver) === "1").length;
  const file: V1File = {
    source: `${base}/api/card_detail (a copy of card.mona.jp's 1.0 cards)`,
    generated_at: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    cards,
  };
  // one card per line: diffs stay readable
  const lines = cards.map((c) => `    ${JSON.stringify(c)}`).join(",\n");
  writeFileSync(
    outPath,
    `{\n  "source": ${JSON.stringify(file.source)},\n  "generated_at": ${JSON.stringify(file.generated_at)},\n  "cards": [\n${lines}\n  ]\n}\n`,
  );
  console.log(
    `${cards.length} cards written to ${outPath} (${all - cards.length} 1.0 cards skipped)`,
  );
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
