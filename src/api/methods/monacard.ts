import type { Json } from "../../shared/json.ts";
import {
  type CardRow,
  currentCard,
  currentCards,
  hasChainCard,
  type Monacard,
  splitTags,
  toMonacard,
} from "../../shared/monacard.ts";
import { type V1Card, v1AsMonacard, v1Cards } from "../../shared/monacard-v1.ts";
import type { ApiContext } from "../context.ts";
import { type MethodDef, RpcError } from "../jsonrpc.ts";
import { db } from "./dex.ts";
import { asInt, asOptString, asStringList } from "./params.ts";

/**
 * Monacard methods (new in monapablock; counterblock had none). A card is an asset whose
 * current description is {"monacard": {…, "cid": …}}; see src/shared/monacard.ts. Assets the
 * chain never made a card may be 1.0 cards (card.mona.jp's frozen list, MB_MONACARD_V1;
 * src/shared/monacard-v1.ts): those come with ver "1" and source "v1", after the chain's.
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
  /** Block of the asset's last issuance (when its description was last set); null for 1.0. */
  block_index: number | null;
  /** "chain": the description on chain; "v1": the 1.0 list (not on chain, not yet moved to 2.0). */
  source: "chain" | "v1";
  /** Pin state on this node's IPFS: pinned, pending, or null (pinning is off or not yet run). */
  pin_status: string | null;
}

function longnameOf(ctx: ApiContext, asset: string): string | null | undefined {
  return (
    db(ctx).prepare("SELECT asset_longname FROM assets WHERE asset = ?").get(asset) as
      | { asset_longname: string | null }
      | undefined
  )?.asset_longname;
}

function out(
  ctx: ApiContext,
  asset: string,
  longname: string | null,
  card: Monacard,
  blockIndex: number | null,
  source: CardOut["source"],
): CardOut {
  const pin = db(ctx).prepare("SELECT status FROM ipfs_pins WHERE cid = ?").get(card.cid) as
    | { status: string }
    | undefined;
  return {
    asset,
    asset_longname: longname,
    ...card,
    block_index: blockIndex,
    source,
    pin_status: pin?.status ?? null,
  };
}

function cardOut(ctx: ApiContext, r: CardRow): CardOut {
  const card = toMonacard(JSON.parse(r.card as string) as Record<string, unknown>);
  return out(ctx, r.asset, longnameOf(ctx, r.asset) ?? null, card, r.block_index, "chain");
}

function v1Out(ctx: ApiContext, c: V1Card): CardOut {
  const longname = longnameOf(ctx, c.asset);
  return out(
    ctx,
    c.asset,
    longname === undefined ? c.asset_longname : longname,
    v1AsMonacard(c),
    null,
    "v1",
  );
}

/** The asset's 1.0 card, when the chain never made the asset a card. */
function v1Card(ctx: ApiContext, asset: string): V1Card | null {
  const c = v1Cards().byAsset.get(asset);
  return c === undefined || hasChainCard(db(ctx), asset) ? null : c;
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
  const res: CardOut[] = [];
  for (const name of assets) {
    const asset = resolveAsset(ctx, name);
    if (asset === null) {
      // a 1.0 card of an asset this index does not know (should not happen on mainnet)
      const c = v1Cards().byAsset.get(name);
      if (c !== undefined) res.push(v1Out(ctx, c));
      continue;
    }
    const row = currentCard(db(ctx), asset);
    if (row !== null) {
      res.push(cardOut(ctx, row));
      continue;
    }
    const c = v1Card(ctx, asset);
    if (c !== null) res.push(v1Out(ctx, c));
  }
  return res;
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
  const all = await ctx.cache.get("monacards", async () => {
    const d = db(ctx);
    const entry = (
      asset: string,
      longname: string | null | undefined,
      card: Monacard,
      outOf: () => CardOut,
    ) => {
      // what a keyword is matched against (case-insensitive)
      const text = [asset, longname, card.name, card.desc, card.tag, card.owner]
        .filter((v) => v !== null && v !== undefined)
        .join("\n")
        .toLowerCase();
      return { card, text, tags: new Set(splitTags(card.tag)), out: outOf };
    };
    const chain = currentCards(d).map((r) => {
      const card = toMonacard(JSON.parse(r.card as string) as Record<string, unknown>);
      return entry(r.asset, longnameOf(ctx, r.asset), card, () => cardOut(ctx, r));
    });
    // 1.0 cards come after the chain's (they are older and not on chain)
    const v1 = v1Cards()
      .list.filter((c) => !hasChainCard(d, c.asset))
      .map((c) => entry(c.asset, c.asset_longname, v1AsMonacard(c), () => v1Out(ctx, c)));
    return [...chain, ...v1];
  });
  const hits = all.filter(
    (c) =>
      tags.every((t) => c.tags.has(t)) &&
      (owner === null || c.card.owner === owner) &&
      (keyword === null || c.text.includes(keyword)),
  );
  return {
    total: hits.length,
    cards: hits.slice(offset, offset + limit).map((c) => c.out()),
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
