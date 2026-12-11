/**
 * Protection for counterparty-core behind the /v2 proxy and the Esplora adapter:
 * a per-IP rate limit and a byte-bounded response cache that is emptied on every block.
 */

export interface RateDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the current window ends. */
  resetSeconds: number;
}

/**
 * Fixed-window counter per IP. With N cluster workers each worker enforces
 * ceil(limit / N): connections are spread round-robin, so the total stays near `limit`.
 */
export class RateLimiter {
  readonly limit: number;
  readonly windowMs: number;
  private readonly exempt: Set<string>;
  private readonly hits = new Map<string, { start: number; count: number }>();
  private lastSweep = 0;

  constructor(limit: number, windowMs: number, exempt: Iterable<string> = []) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.exempt = new Set(exempt);
  }

  get enabled(): boolean {
    return this.limit > 0 && this.windowMs > 0;
  }

  check(ip: string, now = Date.now()): RateDecision | null {
    if (!this.enabled || this.exempt.has(ip)) return null;
    if (now - this.lastSweep > this.windowMs) {
      for (const [k, v] of this.hits) if (now - v.start >= this.windowMs) this.hits.delete(k);
      this.lastSweep = now;
    }
    let h = this.hits.get(ip);
    if (!h || now - h.start >= this.windowMs) {
      h = { start: now, count: 0 };
      this.hits.set(ip, h);
    }
    h.count++;
    return {
      allowed: h.count <= this.limit,
      limit: this.limit,
      remaining: Math.max(0, this.limit - h.count),
      resetSeconds: Math.max(1, Math.ceil((h.start + this.windowMs - now) / 1000)),
    };
  }
}

export interface CachedResponse {
  status: number;
  headers: [string, string][];
  body: Buffer;
}

/** LRU of proxied responses bounded by total bytes; cleared when the local tip changes. */
export class ResponseCache {
  private readonly maxBytes: number;
  private readonly maxEntryBytes: number;
  private readonly tip: () => number | null;
  private readonly map = new Map<string, CachedResponse>();
  private readonly inflight = new Map<string, Promise<CachedResponse | null>>();
  private bytes = 0;
  private height: number | null = null;

  constructor(maxBytes: number, maxEntryBytes: number, tip: () => number | null) {
    this.maxBytes = maxBytes;
    this.maxEntryBytes = maxEntryBytes;
    this.tip = tip;
  }

  get enabled(): boolean {
    return this.maxBytes > 0;
  }

  private sync(): void {
    const h = this.tip();
    if (h !== this.height) {
      this.map.clear();
      this.bytes = 0;
      this.height = h;
    }
  }

  get(key: string): CachedResponse | undefined {
    this.sync();
    const v = this.map.get(key);
    if (v) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }

  /** Fetch once for concurrent callers; store only 200 responses that fit. */
  async load(key: string, fetcher: () => Promise<CachedResponse | null>) {
    const hit = this.get(key);
    if (hit) return { response: hit, cached: true };
    let p = this.inflight.get(key);
    if (!p) {
      const height = this.height;
      p = fetcher()
        .then((r) => {
          if (
            r &&
            r.status === 200 &&
            r.body.length <= this.maxEntryBytes &&
            this.height === height
          ) {
            this.put(key, r);
          }
          return r;
        })
        .finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return { response: await p, cached: false };
  }

  private put(key: string, r: CachedResponse): void {
    const old = this.map.get(key);
    if (old) {
      this.bytes -= old.body.length;
      this.map.delete(key);
    }
    this.map.set(key, r);
    this.bytes += r.body.length;
    while (this.bytes > this.maxBytes) {
      const first = this.map.entries().next();
      if (first.done) break;
      this.bytes -= first.value[1].body.length;
      this.map.delete(first.value[0]);
    }
  }
}

/** v2 routes whose answers change between blocks (mempool, unconfirmed, compose, node RPC). */
export function isCacheableV2(pathAndQuery: string): boolean {
  const [path = "", query = ""] = pathAndQuery.split("?");
  if (/\/mempool(\/|$)|\/compose(\/|$)|^\/v2\/bitcoin\/|^\/v2\/?(healthz)?$/.test(path))
    return false;
  if (/(^|&)show_unconfirmed=(true|1)/i.test(query)) return false;
  return true;
}
