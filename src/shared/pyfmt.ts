/**
 * Python-compatible number text, for fields that counterblock built with str().
 *
 * repr(float) uses the shortest round-trip digits (same digits as JS) but switches
 * to exponent notation below 1e-4 and from 1e16 up, writes "1e-05" style
 * exponents and always keeps ".0" on integral values.
 */
export function pyFloatStr(x: number): string {
  if (Number.isNaN(x)) return "nan";
  if (x === Number.POSITIVE_INFINITY) return "inf";
  if (x === Number.NEGATIVE_INFINITY) return "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const sign = x < 0 ? "-" : "";
  const [mantissa = "0", expText = "0"] = Math.abs(x).toExponential().split("e");
  const exp = Number(expText);
  const digits = mantissa.replace(".", "");
  if (exp < -4 || exp >= 16) {
    const frac = digits.slice(1);
    const e = Math.abs(exp).toString().padStart(2, "0");
    return `${sign}${digits[0]}${frac ? `.${frac}` : ""}e${exp < 0 ? "-" : "+"}${e}`;
  }
  if (exp < 0) return `${sign}0.${"0".repeat(-exp - 1)}${digits}`;
  const intLen = exp + 1;
  if (digits.length <= intLen) return `${sign}${digits.padEnd(intLen, "0")}.0`;
  return `${sign}${digits.slice(0, intLen)}.${digits.slice(intLen)}`;
}

/** Python '{:.8f}'.format(quantity / 10^8) for an integer quantity, computed exactly. */
export function fixed8(quantity: bigint | number, divisible = true): string {
  const q = BigInt(quantity);
  if (!divisible) return `${q}.00000000`;
  const negative = q < 0n;
  const abs = negative ? -q : q;
  return `${negative ? "-" : ""}${abs / 100_000_000n}.${(abs % 100_000_000n).toString().padStart(8, "0")}`;
}
