import assert from "node:assert/strict";
import { test } from "node:test";
import { calculatePrice } from "../src/api/methods/dex.ts";
import { unitPrice } from "../src/indexer/apply.ts";
import { cbFixed8, cbNormalize, D, PyDec } from "../src/shared/pydecimal.ts";

// Expected values were produced by CPython's decimal with counterblock's context
// (prec=8, ROUND_HALF_EVEN).

test("Decimal(float) is the exact binary value", () => {
  assert.equal(D(0.1).toString(), "0.1000000000000000055511151231257827021181583404541015625");
  assert.equal(D(-2.5).toString(), "-2.5");
  assert.equal(D(1e20).toString(), "100000000000000000000");
});

test("division rounds to 8 significant digits", () => {
  assert.equal(D(1n).div(D(3n)).toString(), "0.33333333");
  assert.equal(D(2n).div(D(3n)).toString(), "0.66666667");
  assert.equal(D(0.1).div(D(3n)).toString(), "0.033333333");
  assert.equal(D(123456789n).div(D(7n)).toString(), "17636684");
  assert.equal(D(-1n).div(D(3n), 8, "UP").toString(), "-0.33333334");
});

test("multiplication, addition and int()", () => {
  const m = D(14394799999n).mul(PyDec.parse("0.01000000"));
  assert.equal(m.toBigInt(), 143948000n);
  assert.equal(D(0n).add(D(0.1)).add(D(0.2)).toNumber(), 0.3);
});

test("counterblock normalize_quantity and trade unit prices", () => {
  assert.equal(cbNormalize(14394799999n, true), 143.948);
  assert.equal(cbNormalize(143948000n, true), 1.43948);
  assert.equal(cbNormalize(123456789n, true), 1.2345679);
  assert.equal(cbNormalize(5n, false), 5n);
  assert.equal(unitPrice(1.43948, 143.948), 0.01);
  assert.equal(unitPrice(143.948, 1.43948), 100);
});

test("calculate_price rounds down for BUY and up for SELL", () => {
  assert.equal(calculatePrice(1001000000n, 1000000n, true, true, "BUY"), "0.00099900");
  assert.equal(calculatePrice(14394799999n, 143948000n, true, true, "BUY"), "0.01000000");
  assert.equal(calculatePrice(3n, 10n, false, true, "SELL"), "0.00000004");
  assert.equal(calculatePrice(7n, 123456789n, true, true, "SELL"), "17636685.00000000");
  assert.equal(calculatePrice(7n, 123456789n, true, true, "BUY"), "17636684.00000000");
});

test("burn and dispense amounts are formatted from the 8-digit normalized float", () => {
  assert.equal(cbFixed8(14394799999n), "143.94800000");
  assert.equal(cbFixed8(119899000n), "1.19899000");
  assert.equal(cbFixed8(5n, false), "5.00000000");
});
