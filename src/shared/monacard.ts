import type { Db } from "../indexer/db.ts";
import { v1Cards } from "./monacard-v1.ts";

/**
 * Monacard (https://card.mona.jp/): an asset whose description is JSON with a "monacard"
 * object; its image is on IPFS under "cid". counterblock (v9) did not know Monacards, so
 * everything here is new in monapablock. See migration 0007.
 */

export interface Monacard {
  name: string | null;
  owner: string | null;
  desc: string | null;
  tag: string | null;
  cid: string;
  ver: string | null;
}

/** The "monacard" object of a description, or null (same test as migration 0007). */
export function parseMonacardObject(description: unknown): Record<string, unknown> | null {
  if (typeof description !== "string") return null;
  let v: unknown;
  try {
    v = JSON.parse(description);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const card = (v as Record<string, unknown>).monacard;
  if (typeof card !== "object" || card === null || Array.isArray(card)) return null;
  if (typeof (card as Record<string, unknown>).cid !== "string") return null;
  return card as Record<string, unknown>;
}

function text(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return typeof v === "string" ? v : JSON.stringify(v);
}

export function toMonacard(card: Record<string, unknown>): Monacard {
  return {
    name: text(card.name),
    owner: text(card.owner),
    desc: text(card.desc),
    tag: text(card.tag),
    cid: String(card.cid),
    ver: text(card.ver),
  };
}

/**
 * The tags of a card's "tag" text: separated by half-width commas and spaces (tabs and line
 * breaks too), empty ones dropped, each once, in order. Full-width "、" and "　" do not
 * separate. Same rule as splitTags in ui/lib/monacard.js.
 */
export function splitTags(tag: string | null): string[] {
  if (tag === null) return [];
  return [...new Set(tag.split(/[,\x20\t\r\n]+/).filter((t) => t !== ""))];
}

// CIDv0 (base58btc sha2-256) and CIDv1 in base32 (b…), base58btc (z…) or base36 (k…)
const CID_RE =
  /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,120}|z[1-9A-HJ-NP-Za-km-z]{40,120}|k[0-9a-z]{40,120})$/;

/** A plausible IPFS CID (only the shape: kubo decides the rest). */
export function isCid(s: string): boolean {
  return CID_RE.test(s);
}

/** ipfs://<cid>[/path] → [cid, path] ("" when there is no path), or null. */
export function splitIpfsUrl(url: string): [string, string] | null {
  if (!url.startsWith("ipfs://")) return null;
  const rest = url.slice("ipfs://".length);
  const i = rest.indexOf("/");
  const cid = i < 0 ? rest : rest.slice(0, i);
  const path = i < 0 ? "" : rest.slice(i + 1);
  return isCid(cid) ? [cid, path] : null;
}

export type PinKind = "monacard" | "asset_info" | "image";

/**
 * Every CID seen on chain with its kind: Monacard images (all versions of every card, and the
 * 1.0 cards of MB_MONACARD_V1) and, like counterblock's ipfs.py, ipfs:// extended asset info
 * and the ipfs:// image it names.
 */
export function knownCids(db: Db): Map<string, PinKind> {
  const out = new Map<string, PinKind>();
  for (const r of db.prepare("SELECT DISTINCT cid FROM monacards WHERE cid IS NOT NULL").all() as {
    cid: string;
  }[]) {
    if (isCid(r.cid)) out.set(r.cid, "monacard");
  }
  for (const cid of v1Cards().cids) out.set(cid, "monacard");
  for (const r of db
    .prepare(
      "SELECT DISTINCT description FROM asset_descriptions WHERE description LIKE 'ipfs://%'",
    )
    .all() as { description: string }[]) {
    const s = splitIpfsUrl(r.description);
    if (s !== null && !out.has(s[0])) out.set(s[0], "asset_info");
  }
  for (const r of db
    .prepare(
      "SELECT info_data FROM extinfo_state WHERE info_status = 'valid' AND info_data LIKE '%ipfs://%'",
    )
    .all() as { info_data: string }[]) {
    let image: unknown;
    try {
      image = (JSON.parse(r.info_data) as Record<string, unknown>).image;
    } catch {
      continue;
    }
    const s = typeof image === "string" ? splitIpfsUrl(image) : null;
    if (s !== null && !out.has(s[0])) out.set(s[0], "image");
  }
  return out;
}

/** Whether `cid` was seen on chain or is a 1.0 card's (the /ipfs/ proxy serves nothing else). */
export function isKnownCid(db: Db, cid: string): boolean {
  if (!isCid(cid)) return false;
  if (v1Cards().cids.has(cid)) return true;
  if (db.prepare("SELECT 1 FROM monacards WHERE cid = ? LIMIT 1").get(cid) !== undefined)
    return true;
  return knownCids(db).has(cid);
}

export interface CardRow {
  event_index: number;
  asset: string;
  card: string | null;
  block_index: number;
}

/** Whether the chain ever made the asset a card (then the chain decides, not the 1.0 list). */
export function hasChainCard(db: Db, asset: string): boolean {
  return db.prepare("SELECT 1 FROM monacards WHERE asset = ? LIMIT 1").get(asset) !== undefined;
}

/** The asset's current card (its last row), or null. */
export function currentCard(db: Db, asset: string): CardRow | null {
  const r = db
    .prepare(
      "SELECT event_index, asset, card, block_index FROM monacards WHERE asset = ? ORDER BY event_index DESC LIMIT 1",
    )
    .get(asset) as CardRow | undefined;
  return r === undefined || r.card === null ? null : r;
}

/** Current cards, newest first (by the issuance that made the asset's description a card). */
export function currentCards(db: Db): CardRow[] {
  return db
    .prepare(
      `SELECT m.event_index, m.asset, m.card, m.block_index FROM monacards m
       WHERE m.event_index = (SELECT MAX(event_index) FROM monacards WHERE asset = m.asset)
         AND m.card IS NOT NULL
       ORDER BY m.event_index DESC`,
    )
    .all() as CardRow[];
}
