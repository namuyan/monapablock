import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assetsToAssetPair,
  normalizeQuantity,
  satoshisToDecimalString,
} from "../src/shared/assets.ts";
import { DEFAULT_QUOTE_ASSETS } from "../src/shared/constants.ts";

test("quote asset priority follows QUOTE_ASSETS", () => {
  assert.deepEqual(assetsToAssetPair("XMP", "MONA", DEFAULT_QUOTE_ASSETS), {
    base: "XMP",
    quote: "MONA",
  });
  assert.deepEqual(assetsToAssetPair("MONA", "XMP", DEFAULT_QUOTE_ASSETS), {
    base: "XMP",
    quote: "MONA",
  });
  assert.deepEqual(assetsToAssetPair("XMP", "MPYEN", DEFAULT_QUOTE_ASSETS), {
    base: "MPYEN",
    quote: "XMP",
  });
  assert.deepEqual(assetsToAssetPair("MPYEN", "ZZZ", DEFAULT_QUOTE_ASSETS), {
    base: "ZZZ",
    quote: "MPYEN",
  });
});

test("pairs without a quote asset are ordered by name", () => {
  assert.deepEqual(assetsToAssetPair("BBB", "AAA", DEFAULT_QUOTE_ASSETS), {
    base: "AAA",
    quote: "BBB",
  });
  assert.deepEqual(assetsToAssetPair("A100", "AAA", DEFAULT_QUOTE_ASSETS), {
    base: "A100",
    quote: "AAA",
  });
});

test("satoshis to an exact decimal string", () => {
  assert.equal(satoshisToDecimalString(0n), "0");
  assert.equal(satoshisToDecimalString(1n), "0.00000001");
  assert.equal(satoshisToDecimalString(123456789n), "1.23456789");
  assert.equal(satoshisToDecimalString(100000000n), "1");
  assert.equal(satoshisToDecimalString(-150000000n), "-1.5");
  assert.equal(satoshisToDecimalString(9223372036854775807n), "92233720368.54775807");
});

test("normalizeQuantity matches float(Decimal(q) / Decimal(1e8))", () => {
  assert.equal(normalizeQuantity(150000000n, true), 1.5);
  assert.equal(normalizeQuantity(1n, true), 1e-8);
  // float(D(9223372036854775807) / D(100000000)) == 92233720368.54776
  assert.equal(normalizeQuantity(9223372036854775807n, true), 92233720368.54776);
  assert.equal(normalizeQuantity(42n, false), 42n);
});
