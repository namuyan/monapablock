/**
 * The parts of Python's decimal module that counterblock's DEX code relies on, on bigint.
 *
 * counterblock sets the thread's decimal context to 8 significant digits with
 * ROUND_HALF_EVEN at import time (lib/blockchain.py, modules/dex/dex.py, processor/api.py)
 * and its greenlets share that context, so every D(a) / D(b) in the DEX module is rounded to
 * 8 significant digits, not 8 decimal places. Decimal(float) is the exact binary value of the
 * float. Only values matter here (never the exponent Python would keep), because results are
 * turned into floats or formatted with a fixed number of places.
 */

export type Rounding = "HALF_EVEN" | "DOWN" | "UP";

/** counterblock's context precision (see above). */
export const CB_PREC = 8;

const TEN = 10n;

function pow10(n: number): bigint {
  return TEN ** BigInt(n);
}

function digits(n: bigint): number {
  return (n < 0n ? -n : n).toString().length;
}

export class PyDec {
  /** value = coef * 10^exp */
  readonly coef: bigint;
  readonly exp: number;

  constructor(coef: bigint, exp: number) {
    this.coef = coef;
    this.exp = exp;
  }

  static from(v: bigint | number | PyDec): PyDec {
    if (v instanceof PyDec) return v;
    if (typeof v === "bigint") return new PyDec(v, 0);
    if (Number.isInteger(v) && Number.isSafeInteger(v)) return new PyDec(BigInt(v), 0);
    return PyDec.fromFloat(v);
  }

  /** Decimal(float): the exact value of the IEEE 754 double. */
  static fromFloat(x: number): PyDec {
    if (!Number.isFinite(x)) throw new RangeError(`not a finite number: ${x}`);
    if (x === 0) return new PyDec(0n, 0);
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, x);
    const bits = view.getBigUint64(0);
    const negative = bits >> 63n === 1n;
    const biased = Number((bits >> 52n) & 0x7ffn);
    const fraction = bits & ((1n << 52n) - 1n);
    let m = biased === 0 ? fraction : fraction | (1n << 52n);
    let e = (biased === 0 ? 1 : biased) - 1075;
    while (m > 0n && (m & 1n) === 0n && e < 0) {
      m >>= 1n;
      e++;
    }
    const sign = negative ? -1n : 1n;
    if (e >= 0) return new PyDec(sign * (m << BigInt(e)), 0);
    // m * 2^e = m * 5^-e * 10^e
    return new PyDec(sign * m * 5n ** BigInt(-e), e);
  }

  static parse(text: string): PyDec {
    const m = /^(-?)(\d*)(?:\.(\d*))?$/.exec(text.trim());
    if (!m || `${m[2]}${m[3] ?? ""}` === "") throw new SyntaxError(`not a decimal: ${text}`);
    const frac = m[3] ?? "";
    const coef = BigInt(`${m[1]}${m[2] || "0"}${frac}`);
    return new PyDec(coef, -frac.length);
  }

  isZero(): boolean {
    return this.coef === 0n;
  }

  /** Round to the given exponent (quantize). */
  quantize(exp: number, rounding: Rounding = "HALF_EVEN"): PyDec {
    if (this.exp >= exp) return new PyDec(this.coef * pow10(this.exp - exp), exp);
    return new PyDec(roundDiv(this.coef, pow10(exp - this.exp), rounding), exp);
  }

  /** Round to `prec` significant digits (what every context operation does). */
  round(prec: number, rounding: Rounding = "HALF_EVEN"): PyDec {
    if (this.coef === 0n) return this;
    const d = digits(this.coef);
    if (d <= prec) return this;
    return this.quantize(this.exp + d - prec, rounding);
  }

  add(o: PyDec, prec = CB_PREC, rounding: Rounding = "HALF_EVEN"): PyDec {
    const exp = Math.min(this.exp, o.exp);
    const a = this.coef * pow10(this.exp - exp);
    const b = o.coef * pow10(o.exp - exp);
    return new PyDec(a + b, exp).round(prec, rounding);
  }

  sub(o: PyDec, prec = CB_PREC, rounding: Rounding = "HALF_EVEN"): PyDec {
    return this.add(new PyDec(-o.coef, o.exp), prec, rounding);
  }

  mul(o: PyDec, prec = CB_PREC, rounding: Rounding = "HALF_EVEN"): PyDec {
    return new PyDec(this.coef * o.coef, this.exp + o.exp).round(prec, rounding);
  }

  /** this / o, correctly rounded to `prec` significant digits. */
  div(o: PyDec, prec = CB_PREC, rounding: Rounding = "HALF_EVEN"): PyDec {
    if (o.coef === 0n) throw new RangeError("division by zero");
    if (this.coef === 0n) return new PyDec(0n, 0);
    const negative = this.coef < 0n !== o.coef < 0n;
    const a = this.coef < 0n ? -this.coef : this.coef;
    const b = o.coef < 0n ? -o.coef : o.coef;
    // adjusted exponent of the quotient: compare a/b with powers of ten
    const shift = Math.max(0, digits(b) - digits(a) + prec + 2);
    const approx = (a * pow10(shift)) / b;
    const adj = digits(approx) - 1 + this.exp - o.exp - shift;
    const target = adj - prec + 1;
    // |q| = a * 10^(this.exp - o.exp - target) / b, rounded at exponent `target`
    const k = this.exp - o.exp - target;
    const num = k >= 0 ? a * pow10(k) : a;
    const den = k >= 0 ? b : b * pow10(-k);
    const q = roundDiv(num, den, rounding);
    return new PyDec(negative ? -q : q, target);
  }

  /** int(Decimal): truncate toward zero. */
  toBigInt(): bigint {
    if (this.exp >= 0) return this.coef * pow10(this.exp);
    return this.coef / pow10(-this.exp);
  }

  /** float(Decimal): correctly rounded (Number() of the exact text is too). */
  toNumber(): number {
    return Number(this.toString());
  }

  /** format(d, '.Nf') with the context's rounding. */
  toFixed(places: number, rounding: Rounding = "HALF_EVEN"): string {
    const q = this.quantize(-places, rounding);
    const negative = q.coef < 0n;
    const s = (negative ? -q.coef : q.coef).toString().padStart(places + 1, "0");
    const body = places === 0 ? s : `${s.slice(0, s.length - places)}.${s.slice(-places)}`;
    return negative ? `-${body}` : body;
  }

  /** Plain (non-exponent) text of the value. */
  toString(): string {
    if (this.exp >= 0) return (this.coef * pow10(this.exp)).toString();
    return this.toFixed(-this.exp);
  }

  cmp(o: PyDec): number {
    const exp = Math.min(this.exp, o.exp);
    const a = this.coef * pow10(this.exp - exp);
    const b = o.coef * pow10(o.exp - exp);
    return a < b ? -1 : a > b ? 1 : 0;
  }
}

/** num / den (den > 0) rounded to an integer. */
function roundDiv(num: bigint, den: bigint, rounding: Rounding): bigint {
  const negative = num < 0n;
  const n = negative ? -num : num;
  let q = n / den;
  const r = n % den;
  if (r !== 0n) {
    if (rounding === "UP") q += 1n;
    else if (rounding === "HALF_EVEN") {
      const twice = 2n * r;
      if (twice > den || (twice === den && (q & 1n) === 1n)) q += 1n;
    }
  }
  return negative ? -q : q;
}

/** D(x) for counterblock arguments that are ints or floats. */
export function D(v: bigint | number | PyDec): PyDec {
  return PyDec.from(v);
}

/**
 * counterblock blockchain.normalize_quantity under its 8-digit context: indivisible
 * quantities stay integers, divisible ones are float(D(q) / D(10^8)) with 8 significant
 * digits (e.g. 14394799999 -> 143.948; confirmed against the public counterblock).
 */
export function cbNormalize(quantity: bigint, divisible: boolean): number | bigint {
  if (!divisible) return quantity;
  return D(quantity).div(D(100_000_000n), CB_PREC).toNumber();
}

/** '{:.8f}'.format(normalize_quantity(q, divisible)) as counterblock writes burns and dispenses. */
export function cbFixed8(quantity: bigint, divisible = true): string {
  const n = cbNormalize(quantity, divisible);
  // format() of an int goes through float, like Python's 'f' presentation
  return D(typeof n === "bigint" ? Number(n) : n).toFixed(8, "HALF_EVEN");
}
