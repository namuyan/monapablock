import assert from "node:assert/strict";
import { test } from "node:test";
import { parseJson, stringifyJson } from "../src/shared/json.ts";

test("integers beyond 2^53 are kept exact", () => {
  const v = parseJson('{"quantity": 9223372036854775807, "small": 42, "price": 0.5}') as Record<
    string,
    unknown
  >;
  assert.equal(v.quantity, 9223372036854775807n);
  assert.equal(v.small, 42);
  assert.equal(v.price, 0.5);
});

test("bigint is written as a plain JSON number", () => {
  assert.equal(stringifyJson({ q: 9223372036854775807n, n: 1 }), '{"q":9223372036854775807,"n":1}');
});

test("round trip keeps large integers", () => {
  const text = '[18446744073709551615,-9007199254740993,1.25,"x",null,true]';
  assert.equal(stringifyJson(parseJson(text)), text);
});
