import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { CoreBlock, CoreEvent } from "../../src/core-client/client.ts";
import { stringifyJson } from "../../src/shared/json.ts";

/** A minimal counterparty-core API v2 serving an in-memory chain (events newest first, like core). */
export class FakeCore {
  network = "regtest";
  blocks = new Map<number, CoreBlock>();
  events = new Map<number, CoreEvent[]>();
  requests: string[] = [];
  failNext = 0;
  private server: Server | null = null;
  url = "";

  height(): number | null {
    return this.blocks.size === 0 ? null : Math.max(...this.blocks.keys());
  }

  /** Append blocks start..end with hashes derived from `fork` and optional events per height. */
  build(
    start: number,
    end: number,
    fork = "a",
    events: Record<number, Omit<CoreEvent, "event_index">[]> = {},
  ) {
    let eventIndex = 0;
    for (const evs of this.events.values())
      for (const e of evs) eventIndex = Math.max(eventIndex, e.event_index);
    for (let h = start; h <= end; h++) {
      const prev = this.blocks.get(h - 1);
      this.blocks.set(h, {
        block_index: h,
        block_hash: `${fork}${h}`.padStart(64, "0"),
        block_time: 1_600_000_000 + h * 90,
        previous_block_hash: prev?.block_hash ?? null,
      });
      this.events.set(
        h,
        (events[h] ?? []).map((e) => ({ ...e, block_index: h, event_index: ++eventIndex })),
      );
    }
  }

  truncate(above: number) {
    for (const h of [...this.blocks.keys()]) {
      if (h > above) {
        this.blocks.delete(h);
        this.events.delete(h);
      }
    }
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      this.requests.push(url.pathname + url.search);
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(stringifyJson(body));
      };
      if (this.failNext > 0) {
        this.failNext--;
        return send(503, { error: "unavailable" });
      }
      if (url.pathname === "/v2/") {
        return send(200, {
          result: {
            server_ready: true,
            network: this.network,
            version: "11.5.0",
            backend_height: this.height(),
            counterparty_height: this.height(),
          },
        });
      }
      let m = /^\/v2\/blocks\/(\d+)$/.exec(url.pathname);
      if (m) {
        const b = this.blocks.get(Number(m[1]));
        return b ? send(200, { result: b }) : send(404, { error: "Not found" });
      }
      m = /^\/v2\/blocks\/(\d+)\/events$/.exec(url.pathname);
      if (m) {
        const all = [...(this.events.get(Number(m[1])) ?? [])].sort(
          (a, b) => b.event_index - a.event_index,
        );
        const limit = Number(url.searchParams.get("limit") ?? 100);
        const cursor = url.searchParams.get("cursor");
        const from = cursor === null ? all : all.filter((e) => e.event_index <= Number(cursor));
        const page = from.slice(0, limit);
        const rest = from.slice(limit);
        return send(200, {
          result: page.map((e) => ({
            event_index: e.event_index,
            event: e.event,
            params: e.params,
            tx_hash: e.tx_hash,
            block_index: e.block_index,
          })),
          next_cursor: rest[0]?.event_index ?? null,
          result_count: all.length,
        });
      }
      if (url.pathname === "/v2/events") {
        const names = url.searchParams.get("event_name")?.split(",") ?? null;
        const all = [...this.events.values()]
          .flat()
          .filter((e) => names === null || names.includes(e.event))
          .sort((a, b) => b.event_index - a.event_index);
        const limit = Number(url.searchParams.get("limit") ?? 100);
        const cursor = url.searchParams.get("cursor");
        const from = cursor === null ? all : all.filter((e) => e.event_index <= Number(cursor));
        const page = from.slice(0, limit);
        const rest = from.slice(limit);
        return send(200, {
          result: page.map((e) => ({
            event_index: e.event_index,
            event: e.event,
            params: e.params,
            tx_hash: e.tx_hash,
            block_index: e.block_index,
          })),
          next_cursor: rest[0]?.event_index ?? null,
          result_count: all.length,
        });
      }
      send(404, { error: "Not found" });
    });
    await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (server === null) return;
    this.server = null;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** A local TCP port with nothing listening on it (connection refused). */
export async function closedPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}
