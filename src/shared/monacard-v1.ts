import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isCid, type Monacard } from "./monacard.ts";

/**
 * Monacard 1.0 cards: registered on card.mona.jp (not on chain; images on imgur, later copied
 * to IPFS by card.mona.jp). New 1.0 registrations ended in 2021, so this is a frozen list,
 * shipped as share/monacard-v1.json (made by scripts/monacard-v1.ts from a copy of
 * card.mona.jp's card_detail). An asset with a card on chain (any row in `monacards`, i.e. it
 * moved to 2.0 or later) is decided by the chain; the 1.0 entry is used only for assets the
 * chain never made a card.
 */

export interface V1Card {
  asset: string;
  asset_longname: string | null;
  name: string | null;
  owner: string | null;
  desc: string | null;
  tag: string | null;
  cid: string;
  /** The 1.0 image (imgur), kept for reference. */
  imgur_url: string | null;
  /** card.mona.jp's registration and last update (UNIX seconds). */
  regist_time: number | null;
  update_time: number | null;
}

export interface V1File {
  /** Where the list was copied from and when (written by scripts/monacard-v1.ts). */
  source: string;
  generated_at: string;
  cards: V1Card[];
}

export const DEFAULT_V1_FILE = fileURLToPath(
  new URL("../../share/monacard-v1.json", import.meta.url),
);

export class V1Cards {
  readonly byAsset: ReadonlyMap<string, V1Card>;
  readonly cids: ReadonlySet<string>;
  /** Newest registration first (the order get_monacards lists them in, after on-chain cards). */
  readonly list: readonly V1Card[];

  constructor(cards: readonly V1Card[]) {
    const byAsset = new Map<string, V1Card>();
    for (const c of cards) {
      if (typeof c.asset === "string" && typeof c.cid === "string" && isCid(c.cid))
        byAsset.set(c.asset, c);
    }
    this.byAsset = byAsset;
    this.cids = new Set([...byAsset.values()].map((c) => c.cid));
    this.list = [...byAsset.values()].sort(
      (a, b) => (b.regist_time ?? 0) - (a.regist_time ?? 0) || a.asset.localeCompare(b.asset),
    );
  }

  static readonly EMPTY = new V1Cards([]);

  static load(file: string): V1Cards {
    const data = JSON.parse(readFileSync(file, "utf8")) as Partial<V1File>;
    if (!Array.isArray(data.cards)) throw new Error(`${file}: "cards" is not a list`);
    return new V1Cards(data.cards);
  }
}

/** The card fields of a 1.0 entry, in the shape of an on-chain card ("ver" is "1"). */
export function v1AsMonacard(c: V1Card): Monacard {
  return { name: c.name, owner: c.owner, desc: c.desc, tag: c.tag, cid: c.cid, ver: "1" };
}

/**
 * The description an owner writes to move a 1.0 card to 2.0 (an issuance of quantity 0 with
 * this description; the image is not uploaded again, the 1.0 CID is used). Minified JSON, as
 * the 2.0 spec recommends. Empty fields are left out except the required ones.
 */
export function v2Description(c: V1Card): string {
  const card: Record<string, string> = {
    name: c.name ?? "",
    owner: c.owner ?? "",
    desc: c.desc ?? "",
  };
  if (c.tag !== null && c.tag !== "") card.tag = c.tag;
  card.cid = c.cid;
  card.ver = "2";
  return JSON.stringify({ monacard: card });
}

let current: V1Cards = V1Cards.EMPTY;

/**
 * The 1.0 list in use by this process (MB_MONACARD_V1). Set once at start by the CLI
 * (useV1Cards) so the indexer (pins, thumbnails) and the API see the same list.
 */
export function v1Cards(): V1Cards {
  return current;
}

export function setV1Cards(cards: V1Cards): void {
  current = cards;
}

/**
 * Load the list named by the config (none when MB_MONACARD_V1 is off). A missing or broken
 * file is an error: the operator turned the list on (the default) and should know it is not
 * served; MB_MONACARD_V1=false turns it off.
 */
export function useV1Cards(config: { monacardV1File: string | null }): V1Cards {
  if (config.monacardV1File === null) {
    current = V1Cards.EMPTY;
    return current;
  }
  try {
    current = V1Cards.load(config.monacardV1File);
  } catch (e) {
    throw new Error(
      `cannot read the Monacard 1.0 list (MB_MONACARD_V1_FILE; MB_MONACARD_V1=false turns it off): ${(e as Error).message}`,
    );
  }
  return current;
}
