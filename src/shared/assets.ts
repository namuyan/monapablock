import { UNIT } from "./constants.ts";

/**
 * counterblock util.assets_to_asset_pair: the first asset of `quoteAssets` found
 * in the pair is the quote; otherwise the pair is ordered by name (Python string
 * comparison, which equals JS code-unit comparison for asset names).
 */
export function assetsToAssetPair(
  asset1: string,
  asset2: string,
  quoteAssets: readonly string[],
): { base: string; quote: string } {
  for (const quoteAsset of quoteAssets) {
    if (asset1 === quoteAsset || asset2 === quoteAsset) {
      return asset1 === quoteAsset
        ? { base: asset2, quote: asset1 }
        : { base: asset1, quote: asset2 };
    }
  }
  return asset1 < asset2 ? { base: asset1, quote: asset2 } : { base: asset2, quote: asset1 };
}

/** Exact decimal string of quantity / 10^8, e.g. 123456789n -> "1.23456789". */
export function satoshisToDecimalString(quantity: bigint): string {
  const negative = quantity < 0n;
  const abs = negative ? -quantity : quantity;
  const whole = abs / UNIT;
  const frac = (abs % UNIT).toString().padStart(8, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${frac === "" ? "" : `.${frac}`}`;
}

/**
 * counterblock blockchain.normalize_quantity: float(D(quantity) / D(UNIT)) for
 * divisible assets, the integer itself otherwise. Number() of the exact decimal
 * string rounds once, as Python's float(Decimal) does.
 */
export function normalizeQuantity(quantity: bigint, divisible: boolean): number | bigint {
  if (!divisible) return quantity;
  return Number(satoshisToDecimalString(quantity));
}
