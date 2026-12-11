/**
 * JSON with exact large integers.
 *
 * Quantities in Monaparty are 64-bit integers; JSON.parse turns those above 2^53 into
 * rounded numbers. parseJson keeps them exact as BigInt where the browser gives the
 * reviver the source text (JSON.parse source text access: Chrome 114+, Firefox 135+,
 * Safari 18.4+, Node 21+). Elsewhere they stay numbers (rounded).
 */

/** @param {string} text */
export function parseJson(text) {
  return JSON.parse(text, (_key, value, context) => {
    if (
      typeof value === "number" &&
      !Number.isSafeInteger(value) &&
      context !== undefined &&
      typeof context.source === "string" &&
      /^-?\d+$/.test(context.source)
    ) {
      return BigInt(context.source);
    }
    return value;
  });
}

/**
 * JSON text with BigInt written as plain integers.
 * @param {unknown} value
 * @param {number} [space]
 */
export function stringifyJson(value, space) {
  const marked = JSON.stringify(
    value,
    (_k, v) => (typeof v === "bigint" ? `\u0000big:${v}\u0000` : v),
    space,
  );
  return marked === undefined ? "" : marked.replace(/"\\u0000big:(-?\d+)\\u0000"/g, "$1");
}
