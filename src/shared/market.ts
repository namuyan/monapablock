/**
 * counterblock modules/dex/assets_trading.py on monapablock.db: market prices (VWAP of the
 * last trades), prices against XMP and MONA, supplies and market caps. Shared by the API
 * (computed per block, with the tip's block time as "now") and the indexer (market cap
 * history). Decimal steps use counterblock's 8-digit context (pydecimal.ts).
 */
import type { CoreClient } from "../core-client/client.ts";
import type { Db } from "../indexer/db.ts";
import { assetsToAssetPair } from "./assets.ts";
import { BTC, XCP } from "./constants.ts";
import type { Json } from "./json.ts";
import { parseJson } from "./json.ts";
import { cbNormalize, D } from "./pydecimal.ts";

/** config.MARKET_PRICE_DERIVE_NUM_POINTS */
export const MARKET_PRICE_DERIVE_NUM_POINTS = 8;
export const DAY = 24 * 60 * 60;

export const xcp = XCP.toLowerCase();
export const btc = BTC.toLowerCase();

export interface PriceSummary {
  market_price: number | null;
  base_asset: string;
  quote_asset: string;
  /** [block_time ms, unit_price, base_quantity_normalized, quote_quantity_normalized, block_index] */
  last_trades: (number | bigint)[][];
}

export interface Primitives {
  mps: PriceSummary | null;
  xcpBtc: number | null;
  btcXcp: number | null;
}

export interface PriceInfo {
  inXcp: PriceSummary | null;
  inBtc: PriceSummary | null;
  priceInXcp: number | null;
  priceInBtc: number | null;
  aggInXcp: number | null;
  aggInBtc: number | null;
}

/**
 * get_supply(XMP) from API v2. `/v2/assets/<name>` also matches asset_longname without case,
 * and Monaparty allows longnames without a dot, so it can return another asset (e.g. one whose
 * longname is "Xmp"): only an answer for XMP itself counts. null if core has no such answer.
 */
export async function fetchXcpSupply(core: CoreClient): Promise<bigint | null> {
  const a = await core.get<Record<string, Json>>(`/v2/assets/${XCP}`);
  if (!a || a.asset !== XCP || a.supply === undefined || a.supply === null) return null;
  return BigInt(String(a.supply));
}

export function n(v: number | bigint | null | undefined): number {
  return typeof v === "bigint" ? Number(v) : (v ?? 0);
}

/** calc_inverse */
export function inverse(x: number): number {
  return D(1n).div(D(x)).toNumber();
}

/** calc_price_change */
export function priceChange(open: number, close: number): number {
  return D(100n)
    .mul(D(close).sub(D(open)))
    .div(D(open))
    .toNumber();
}

/** blockchain.get_btc_supply(normalize=False): Bitcoin-style halvings every 1,051,200 blocks. */
export function btcSupply(blockCount: number): bigint {
  let remaining = blockCount;
  let total = 0;
  let reward = 50.0;
  const halving = 1051200;
  while (remaining > 0) {
    if (remaining >= halving) {
      remaining -= halving;
      total += halving * reward;
      reward /= 2;
    } else {
      total += remaining * reward;
      remaining = 0;
    }
  }
  return BigInt(Math.trunc(total * 1e8));
}

interface TradeRow {
  block_index: number;
  block_time: number;
  unit_price: number;
  base_quantity_normalized: number | bigint;
  quote_quantity_normalized: number | bigint;
}

export class MarketCalc {
  private readonly db: Db;
  private readonly quoteAssets: readonly string[];
  /** get_supply(XMP), raw. counterblock always uses the current value (even for history). */
  private readonly xcpSupply: bigint | null;
  private readonly tipBlock: number;
  private readonly summaries = new Map<string, PriceSummary | null>();

  constructor(db: Db, quoteAssets: readonly string[], xcpSupply: bigint | null, tipBlock: number) {
    this.db = db;
    this.quoteAssets = quoteAssets;
    this.xcpSupply = xcpSupply;
    this.tipBlock = tipBlock;
  }

  pair(a1: string, a2: string) {
    return assetsToAssetPair(a1, a2, this.quoteAssets);
  }

  known(asset: string): boolean {
    return this.db.prepare("SELECT 1 FROM assets WHERE asset = ?").get(asset) !== undefined;
  }

  /** get_market_price_summary (start defaults to 10 days before `end`). */
  priceSummary(
    asset1: string,
    asset2: string,
    withLastTrades: number,
    end: number,
    start: number | null = null,
  ): PriceSummary | null {
    if (!Number.isInteger(withLastTrades) || withLastTrades < 0 || withLastTrades > 30) {
      throw new Error("Invalid with_last_trades");
    }
    const from = start ?? end - 10 * DAY;
    const { base, quote } = this.pair(asset1, asset2);
    if (!this.known(base) || !this.known(quote)) throw new Error("Invalid asset(s)");
    const key = `${base}/${quote}/${withLastTrades}/${from}/${end}`;
    if (this.summaries.has(key)) return clone(this.summaries.get(key) ?? null);
    const rows = this.db
      .prepare(
        `SELECT block_index, block_time, unit_price, base_quantity_normalized, quote_quantity_normalized
         FROM trades WHERE base_asset = ? AND quote_asset = ? AND block_time >= ? AND block_time <= ?
         ORDER BY block_time DESC, message_index ASC LIMIT ?`,
      )
      .safeIntegers(false)
      .all(
        base,
        quote,
        from,
        end,
        Math.max(MARKET_PRICE_DERIVE_NUM_POINTS, withLastTrades),
      ) as TradeRow[];
    let result: PriceSummary | null = null;
    if (rows.length > 0) {
      rows.reverse();
      const k = Math.min(rows.length, MARKET_PRICE_DERIVE_NUM_POINTS);
      let num = 0;
      let den = 0;
      for (let i = 0; i < k; i++) {
        const t = rows[i] as TradeRow;
        const w = n(t.base_quantity_normalized) + n(t.quote_quantity_normalized);
        num += t.unit_price * w;
        den += w;
      }
      result = {
        market_price: den !== 0 ? num / den : null,
        base_asset: base,
        quote_asset: quote,
        last_trades:
          withLastTrades > 0
            ? rows.map((t) => [
                t.block_time * 1000,
                t.unit_price,
                t.base_quantity_normalized,
                t.quote_quantity_normalized,
                t.block_index,
              ])
            : [],
      };
    }
    this.summaries.set(key, result);
    return clone(result);
  }

  /** get_price_primitives */
  primitives(end: number, start: number | null = null): Primitives {
    const mps = this.priceSummary(XCP, BTC, 0, end, start);
    const xcpBtc = mps ? mps.market_price : null;
    const btcXcp = mps?.market_price ? inverse(mps.market_price) : null;
    return { mps, xcpBtc, btcXcp };
  }

  /** get_xcp_btc_price_info */
  priceInfo(
    asset: string,
    p: Primitives,
    withLastTrades: number,
    end: number,
    start: number | null = null,
  ): PriceInfo {
    if (asset !== BTC && asset !== XCP) {
      const inXcp = this.priceSummary(asset, XCP, withLastTrades, end, start);
      const inBtc = this.priceSummary(asset, BTC, withLastTrades, end, start);
      let priceInXcp: number | null = null;
      let aggInXcp: number | null = null;
      if (inXcp) {
        priceInXcp = inXcp.market_price;
        aggInXcp = p.xcpBtc ? average(inXcp.market_price, p.xcpBtc) : null;
      }
      let priceInBtc: number | null = null;
      let aggInBtc: number | null = null;
      if (inBtc) {
        priceInBtc = inBtc.market_price;
        aggInBtc = p.btcXcp ? average(inBtc.market_price, p.btcXcp) : null;
      }
      return { inXcp, inBtc, priceInXcp, priceInBtc, aggInXcp, aggInBtc };
    }
    const inXcp = p.mps;
    let inBtc: PriceSummary | null = null;
    if (p.mps) {
      inBtc = clone(p.mps) as PriceSummary;
      inBtc.market_price = inBtc.market_price === null ? null : inverse(inBtc.market_price);
      inBtc.base_asset = BTC;
      inBtc.quote_asset = XCP;
      for (const t of inBtc.last_trades) {
        t[1] = inverse(n(t[1]));
        const b = t[2] as number | bigint;
        t[2] = t[3] as number | bigint;
        t[3] = b;
      }
    }
    if (asset === XCP) {
      return {
        inXcp,
        inBtc,
        priceInXcp: 1.0,
        priceInBtc: inBtc ? inBtc.market_price : null,
        aggInXcp: 1.0,
        aggInBtc: p.btcXcp,
      };
    }
    return {
      inXcp,
      inBtc,
      priceInXcp: inXcp ? inXcp.market_price : null,
      priceInBtc: 1.0,
      aggInXcp: p.xcpBtc,
      aggInBtc: 1.0,
    };
  }

  /** First block at or after `time` (database.get_block_indexes_for_dates end), else the tip. */
  blockAt(time: number): number {
    const r = this.db
      .prepare(
        "SELECT block_index FROM blocks WHERE block_time >= ? ORDER BY block_time, block_index LIMIT 1",
      )
      .get(time) as { block_index: number } | undefined;
    return r ? r.block_index : this.tipBlock;
  }

  /** get_asset_info(asset, at_dt)['total_issued_normalized']; null if unknown at that time. */
  supplyNormalized(asset: string, at: number | null): number | bigint | null {
    if (asset === XCP) return this.xcpSupply === null ? null : cbNormalize(this.xcpSupply, true);
    if (asset === BTC) {
      return cbNormalize(btcSupply(at === null ? this.tipBlock : this.blockAt(at)), true);
    }
    const rows = this.db
      .prepare(
        `SELECT event, params FROM asset_history
         WHERE asset = ? AND event IN ('ASSET_ISSUANCE', 'RESET_ISSUANCE')${at === null ? "" : " AND block_time <= ?"}
         ORDER BY event_index`,
      )
      .all(...(at === null ? [asset] : [asset, at])) as { event: string; params: string }[];
    if (rows.length === 0) return null;
    // tracked_assets: the first issuance creates the asset, later ones with quantity add to it
    let total: number | bigint | null = null;
    for (const r of rows) {
      const p = parseJson(r.params) as Record<string, Json>;
      if (truthy(p.transfer)) continue;
      const q = BigInt(String(p.quantity ?? 0));
      const norm = cbNormalize(q, truthy(p.divisible));
      if (total === null) total = norm;
      else if (q !== 0n)
        total =
          typeof total === "bigint" && typeof norm === "bigint" ? total + norm : n(total) + n(norm);
    }
    return total;
  }

  /** calc_market_cap */
  marketCap(supply: number | bigint, inXcp: number | null, inBtc: number | null) {
    return {
      xcp: inXcp ? D(supply).div(D(inXcp)).toNumber() : null,
      btc: inBtc ? D(supply).div(D(inBtc)).toNumber() : null,
    };
  }
}

function average(a: number | null, b: number): number | null {
  return a === null ? null : D(a).add(D(b)).div(D(2n)).toNumber();
}

function truthy(v: Json | undefined): boolean {
  return v === true || v === 1 || v === 1n || v === "1" || v === "true";
}

function clone<T>(v: T): T {
  if (v === null) return v;
  const s = v as unknown as PriceSummary;
  return { ...s, last_trades: s.last_trades.map((t) => [...t]) } as unknown as T;
}
