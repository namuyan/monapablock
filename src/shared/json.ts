import { isInteger, isSafeNumber, parse, stringify } from "lossless-json";

/**
 * JSON with exact integers.
 *
 * Quantities in Monaparty go up to 2^63-1, beyond Number.MAX_SAFE_INTEGER, so the
 * plain JSON.parse silently corrupts them. Integers that are not safe become
 * bigint; everything else becomes number. stringify writes bigint as a plain
 * JSON number, like Python's json module did in counterblock.
 */
export type Json = null | boolean | number | bigint | string | Json[] | { [key: string]: Json };

function parseNumber(value: string): number | bigint {
  if (isInteger(value) && !isSafeNumber(value)) return BigInt(value);
  return Number(value);
}

export function parseJson(text: string): Json {
  return parse(text, null, parseNumber) as Json;
}

export function stringifyJson(value: unknown): string {
  const out = stringify(value);
  if (out === undefined) throw new TypeError("value is not serializable to JSON");
  return out;
}

/** JSON text that is already serialized (sent as is; see the per-block RPC cache). */
export class RawJson {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}

/** stringifyJson, but RawJson is sent as its text. */
export function toJsonText(value: unknown): string {
  return value instanceof RawJson ? value.text : stringifyJson(value);
}
