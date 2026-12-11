import { BTC, XCP } from "../shared/constants.ts";
import { MarketCalc } from "../shared/market.ts";
import { type Db, getMeta, setMeta } from "./db.ts";

interface TradeRef {
  block_index: number;
  block_time: number;
  base_asset: string;
  quote_asset: string;
  message_index: number;
}

/**
 * counterblock compile_asset_market_info (second half): for every block with new trades,
 * once per asset (the block's later trades first), compute the market cap in XMP and in MONA
 * at that block's time and record it when it differs from the previous point.
 * `xcpSupply` is get_supply(XMP) now, as counterblock used (null: XMP's points are skipped).
 * Returns the points written.
 */
export function compileMarketCaps(
  db: Db,
  quoteAssets: readonly string[],
  xcpSupply: bigint | null,
): number {
  const last = Number(getMeta(db, "marketcap_last_block") ?? 0);
  const tip = (db.prepare("SELECT MAX(block_index) AS h FROM blocks").get() as { h: number | null })
    .h;
  if (tip === null || tip <= last) return 0;
  const m = new MarketCalc(db, quoteAssets, xcpSupply, tip);
  const trades = db
    .prepare(
      `SELECT block_index, block_time, base_asset, quote_asset, message_index FROM trades
       WHERE block_index > ? AND block_index <= ? ORDER BY block_index, message_index`,
    )
    .all(last, tip) as TradeRef[];
  const prevStmt = db.prepare(
    `SELECT market_cap FROM marketcap_history WHERE market_cap_as = ? AND asset = ? AND block_index < ?
     ORDER BY block_index DESC, rowid DESC LIMIT 1`,
  );
  const insert = db.prepare(
    `INSERT INTO marketcap_history (block_index, block_time, asset, market_cap, market_cap_as, message_index)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  let written = 0;
  db.transaction(() => {
    let i = 0;
    while (i < trades.length) {
      const block = (trades[i] as TradeRef).block_index;
      let j = i;
      while (j < trades.length && (trades[j] as TradeRef).block_index === block) j++;
      const inBlock = trades.slice(i, j).reverse();
      i = j;
      const time = (inBlock[0] as TradeRef).block_time;
      const prim = m.primitives(time);
      const done = new Set<string>();
      for (const t of inBlock) {
        const assets = [t.base_asset, t.quote_asset].filter((a) => !done.has(a));
        for (const a of assets) done.add(a);
        for (const asset of assets) {
          const supply = m.supplyNormalized(asset, t.block_time);
          if (supply === null) continue;
          const info = m.priceInfo(asset, prim, 0, t.block_time);
          const cap = m.marketCap(supply, info.priceInXcp, info.priceInBtc);
          for (const as of [XCP, BTC]) {
            const value = as === XCP ? cap.xcp : cap.btc;
            const prev = prevStmt.get(as, asset, t.block_index) as
              | { market_cap: number }
              | undefined;
            if (value && (!prev || prev.market_cap !== value)) {
              insert.run(t.block_index, t.block_time, asset, value, as, t.message_index);
              written++;
            }
          }
        }
      }
    }
    setMeta(db, "marketcap_last_block", String(tip));
  })();
  return written;
}
