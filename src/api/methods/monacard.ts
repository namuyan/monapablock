import type { Json } from "../../shared/json.ts";
import {
  type CardRow,
  currentCard,
  currentCards,
  splitTags,
  toMonacard,
} from "../../shared/monacard.ts";
import type { ApiContext } from "../context.ts";
import { type MethodDef, RpcError } from "../jsonrpc.ts";
import { db } from "./dex.ts";
import { asInt, asOptString, asStringList } from "./params.ts";

/**
 * Monacard methods (new in monapablock; counterblock had none). A card is an asset whose
 * current description is {"monacard": {…, "cid": …}}; see src/shared/monacard.ts.
 */

const MAX_LIMIT = 1000;

export interface CardOut {
  asset: string;
  asset_longname: string | null;
  name: string | null;
  owner: string | null;
  desc: string | null;
  tag: string | null;
  cid: string;
  ver: string | null;
  /** Block of the asset's last issuance (when its description was last set). */
  block_index: number;
  /** Pin state on this node's IPFS: pinned, pending, or null (pinning is off or not yet run). */
  pin_status: string | null;
}

function cardOut(ctx: ApiContext, r: CardRow): CardOut {
  const d = db(ctx);
  const card = toMonacard(JSON.parse(r.card as string) as Record<string, unknown>);
  const asset = d.prepare("SELECT asset_longname FROM assets WHERE asset = ?").get(r.asset) as
    | { asset_longname: string | null }
    | undefined;
  const pin = d.prepare("SELECT status FROM ipfs_pins WHERE cid = ?").get(card.cid) as
    | { status: string }
    | undefined;
  return {
    asset: r.asset,
    asset_longname: asset?.asset_longname ?? null,
    ...card,
    block_index: r.block_index,
    pin_status: pin?.status ?? null,
  };
}

/** An asset name, or a longname (A.B) resolved through the assets table. */
function resolveAsset(ctx: ApiContext, name: string): string | null {
  const r = db(ctx)
    .prepare("SELECT asset FROM assets WHERE asset = ? OR asset_longname = ? LIMIT 1")
    .get(name, name) as { asset: string } | undefined;
  return r?.asset ?? null;
}

function getMonacardInfo(ctx: ApiContext, p: Record<string, Json>): CardOut[] {
  const assets = asStringList(p.assets, "assets must be a list of asset names");
  if (assets.length > MAX_LIMIT) throw new RpcError(`at most ${MAX_LIMIT} assets`);
  const out: CardOut[] = [];
  for (const name of assets) {
    const asset = resolveAsset(ctx, name);
    const row = asset === null ? null : currentCard(db(ctx), asset);
    if (row !== null) out.push(cardOut(ctx, row));
  }
  return out;
}

async function getMonacards(ctx: ApiContext, p: Record<string, Json>) {
  // one tag, or several separated like a card's tags (a card must have all of them)
  const tagText = asOptString(p.tag, "tag");
  const tags = tagText === null ? [] : splitTags(tagText);
  const keyword = asOptString(p.keyword, "keyword")?.toLowerCase() ?? null;
  const owner = asOptString(p.owner, "owner");
  const limit = asInt(p.limit, "limit", 100);
  const offset = asInt(p.offset, "offset", 0);
  if (limit < 1 || limit > MAX_LIMIT) throw new RpcError(`limit must be 1 to ${MAX_LIMIT}`);
  if (offset < 0) throw new RpcError("offset must not be negative");
  const all = await ctx.cache.get("monacards", async () =>
    currentCards(db(ctx)).map((r) => {
      const card = toMonacard(JSON.parse(r.card as string) as Record<string, unknown>);
      const longname = (
        db(ctx).prepare("SELECT asset_longname FROM assets WHERE asset = ?").get(r.asset) as
          | { asset_longname: string | null }
          | undefined
      )?.asset_longname;
      // what a keyword is matched against (case-insensitive)
      const text = [r.asset, longname, card.name, card.desc, card.tag, card.owner]
        .filter((v) => v !== null && v !== undefined)
        .join("\n")
        .toLowerCase();
      return { row: r, card, text, tags: new Set(splitTags(card.tag)) };
    }),
  );
  const hits = all.filter(
    (c) =>
      tags.every((t) => c.tags.has(t)) &&
      (owner === null || c.card.owner === owner) &&
      (keyword === null || c.text.includes(keyword)),
  );
  return {
    total: hits.length,
    cards: hits.slice(offset, offset + limit).map((c) => cardOut(ctx, c.row)),
  };
}

export const monacardMethods: Record<string, MethodDef> = {
  get_monacard_info: {
    params: ["assets"],
    required: ["assets"],
    fn: (p, ctx) => getMonacardInfo(ctx, p),
  },
  get_monacards: {
    params: ["keyword", "tag", "owner", "limit", "offset"],
    fn: (p, ctx) => getMonacards(ctx, p),
  },
};
