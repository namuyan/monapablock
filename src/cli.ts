#!/usr/bin/env node
import { fork } from "node:child_process";
import cluster from "node:cluster";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { AddrReader, openAddrDb } from "./addrindex/db.ts";
import { AddrIndexError, AddrIndexer } from "./addrindex/indexer.ts";
import { JsonRpcClient } from "./api/upstreams.ts";
import { CoreClient } from "./core-client/client.ts";
import { getMeta, lastBlock, openDb, rollbackTo, SCHEMA_VERSION } from "./indexer/db.ts";
import { Indexer, IndexerError } from "./indexer/indexer.ts";
import { openThumbDb, runThumbWorker, ThumbMaker } from "./indexer/thumbs.ts";
import { loadConfig, redactConfig } from "./shared/config.ts";
import { stringifyJson } from "./shared/json.ts";
import { createLogger } from "./shared/log.ts";
import { useV1Cards } from "./shared/monacard-v1.ts";

const USAGE = `usage: monapablock <command>

commands:
  index             follow counterparty-core and build the aggregate database
  reindex [height] [--yes]
                    delete indexed data above <height> (everything if omitted); \`index\` rebuilds it.
                    asks before deleting (without a terminal, --yes is required)
  addrindex         follow Monacoin Core and build the address index (UTXOs, replaces indexd)
  status            print the indexed height and schema version
  serve             serve the counterblock-compatible API, the /v2 proxy, Esplora and the UI
  config            print the effective configuration (secrets masked)
  version           print the version

settings are read from MB_* environment variables (see README.md)`;

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  };
  return pkg.version;
}

async function index(): Promise<number> {
  const config = loadConfig();
  const log = createLogger(config.logLevel, "indexer");
  const v1 = useV1Cards(config);
  if (config.monacardV1File !== null) log.info({ cards: v1.byAsset.size }, "Monacard 1.0 list");
  const db = openDb(config.dbPath);
  const core = new CoreClient(config.coreUrl);
  const spawnThumbWorker = () =>
    fork(fileURLToPath(import.meta.url), ["thumbs-worker"], { serialization: "json" });
  const indexer = new Indexer(db, core, log, config, { spawnThumbWorker });
  const ac = new AbortController();
  const stop = () => {
    log.info("stopping");
    ac.abort();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  log.info({ config: redactConfig(config), version: version() }, "starting indexer");
  try {
    await indexer.run(ac.signal);
    return 0;
  } catch (e) {
    log.error(
      { err: (e as Error).message },
      e instanceof IndexerError ? "indexer stopped" : "indexer crashed",
    );
    return 1;
  } finally {
    db.close();
  }
}

/** Child of `index` (src/indexer/thumb-scheduler.ts): makes thumbnails one at a time. */
async function thumbsWorker(): Promise<number> {
  const config = loadConfig();
  const log = createLogger(config.logLevel, "thumbs");
  useV1Cards(config);
  if (!config.ipfsApiUrl) {
    log.error("MB_IPFS is off");
    return 1;
  }
  const main = openDb(config.dbPath, { readonly: true });
  const tdb = openThumbDb(config.thumbDbPath);
  const maker = new ThumbMaker(main, tdb, {
    apiUrl: config.ipfsApiUrl,
    width: config.thumbWidth,
    maxBytes: config.thumbMaxBytes,
  });
  const ac = new AbortController();
  let caughtUp = false;
  process.on("message", (m: { caughtUp?: boolean }) => {
    if (m.caughtUp === true) caughtUp = true;
  });
  // the parent stopped or died: finish the current image and leave
  process.once("disconnect", () => ac.abort());
  process.once("SIGINT", () => ac.abort());
  process.once("SIGTERM", () => ac.abort());
  try {
    await runThumbWorker(maker, log, ac.signal, () => caughtUp, undefined, config.logIntervalMs);
    return 0;
  } catch (e) {
    log.error({ err: (e as Error).message }, "thumbnail worker failed");
    return 1;
  } finally {
    tdb.close();
    main.close();
    if (process.connected) process.disconnect?.();
  }
}

async function addrindex(): Promise<number> {
  const config = loadConfig();
  const log = createLogger(config.logLevel, "addrindex");
  if (!config.backendRpcUrl) {
    log.error("MB_BACKEND_RPC_URL (Monacoin Core RPC) is required");
    return 1;
  }
  const db = openAddrDb(config.addrDbPath, { cacheMb: config.addrCacheMb });
  const rpc = new JsonRpcClient(config.backendRpcUrl, Math.max(config.upstreamTimeoutMs, 120_000));
  const indexer = new AddrIndexer(db, rpc, log, config);
  const ac = new AbortController();
  const stop = () => {
    log.info("stopping");
    ac.abort();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  log.info(
    { config: redactConfig(config), version: version(), tip: indexer.tip()?.height ?? null },
    "starting address indexer",
  );
  try {
    await indexer.run(ac.signal);
    return 0;
  } catch (e) {
    log.error(
      { err: (e as Error).message },
      e instanceof AddrIndexError ? "addrindex stopped" : "addrindex crashed",
    );
    return 1;
  } finally {
    db.close();
  }
}

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

async function reindex(args: string[]): Promise<number> {
  const yes = args.includes("--yes") || args.includes("-y");
  const arg = args.find((a) => a !== "--yes" && a !== "-y");
  const config = loadConfig();
  const height = arg === undefined ? config.startBlock - 1 : Number(arg);
  if (!Number.isInteger(height) || height < -1) {
    console.error(`invalid height: ${arg}`);
    return 1;
  }
  const db = openDb(config.dbPath);
  try {
    const tip = lastBlock(db)?.block_index ?? null;
    if (tip === null || tip <= height) {
      console.log(`nothing to delete: the indexed height is ${tip ?? "none"}`);
      return 0;
    }
    const what =
      arg === undefined
        ? `ALL indexed data (blocks ${config.startBlock}..${tip}); \`index\` takes hours to rebuild it`
        : `indexed data of blocks ${height + 1}..${tip} (${tip - height} blocks)`;
    if (!yes) {
      if (!process.stdin.isTTY) {
        console.error(`reindex would delete ${what}. Add --yes to do it.`);
        return 1;
      }
      if (!(await confirm(`This deletes ${what} from ${config.dbPath}.\nContinue? [y/N] `))) {
        console.log("cancelled");
        return 1;
      }
    }
    const deleted = rollbackTo(db, height);
    console.log(
      `deleted ${deleted} rows above block ${height}; run \`monapablock index\` to rebuild`,
    );
    return 0;
  } finally {
    db.close();
  }
}

async function serveWorker(): Promise<number> {
  const config = loadConfig();
  const log = createLogger(config.logLevel, "api");
  useV1Cards(config);
  // loaded here so that the cluster primary (which only supervises) stays small
  const { createContext } = await import("./api/context.ts");
  const { buildServer } = await import("./api/server.ts");
  const ctx = createContext(config, log, version());
  const app = buildServer(ctx);
  // v9 reference check: the cluster primary runs it and sends the state; a single process runs it
  let guard: { stop(): void } | null = null;
  const view = ctx.v9Guard;
  if (view) {
    const { isGuardMessage, startV9Guard } = await import("./api/v9-guard.ts");
    if (cluster.isWorker) {
      process.on("message", (m) => {
        if (isGuardMessage(m)) view.set(m.state);
      });
    } else {
      guard = startV9Guard(config, createLogger(config.logLevel, "v9-guard"), (s) => view.set(s));
    }
  }
  const stop = async () => {
    guard?.stop();
    await app.close();
    ctx.indexDb.close();
    ctx.addr.close();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await app.listen({ host: config.host, port: config.port });
  if (!cluster.isWorker) {
    log.info(
      { config: redactConfig(config), version: version() },
      `listening on http://${config.host}:${config.port}`,
    );
  }
  return new Promise<number>(() => {}); // runs until a signal
}

async function serve(): Promise<number> {
  const config = loadConfig();
  // fail here, once, rather than in every worker (which the primary would restart forever)
  if (cluster.isPrimary) useV1Cards(config);
  if (cluster.isPrimary && config.rateLimit > 0 && config.trustProxy === "none") {
    createLogger(config.logLevel, "api").warn(
      "MB_TRUST_PROXY is none: behind a reverse proxy (Caddy: xff, cloudflared: cf) every client looks like 127.0.0.1 and is exempt from the rate limit",
    );
  }
  if (config.workers <= 1 || cluster.isWorker) return serveWorker();
  const log = createLogger(config.logLevel, "api");
  log.info(
    { config: redactConfig(config), version: version() },
    `starting ${config.workers} workers on http://${config.host}:${config.port}`,
  );
  let stopping = false;
  let guard: { stop(): void } | null = null;
  if (config.v9Url) {
    const { GUARD_MESSAGE, startV9Guard } = await import("./api/v9-guard.ts");
    let last: import("./api/v9-guard.ts").GuardState | null = null;
    const send = (w: import("node:cluster").Worker | undefined) => {
      if (last && w?.isConnected()) w.send({ type: GUARD_MESSAGE, state: last });
    };
    guard = startV9Guard(config, createLogger(config.logLevel, "v9-guard"), (s) => {
      last = s;
      for (const w of Object.values(cluster.workers ?? {})) send(w);
    });
    cluster.on("online", (w) => send(w));
  }
  const fork = () => cluster.fork();
  for (let i = 0; i < config.workers; i++) fork();
  cluster.on("exit", (worker, code, signal) => {
    if (stopping) return;
    log.error({ pid: worker.process.pid, code, signal }, "worker exited; restarting");
    setTimeout(fork, 1000);
  });
  const stop = () => {
    stopping = true;
    guard?.stop();
    for (const w of Object.values(cluster.workers ?? {})) w?.kill("SIGTERM");
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return new Promise<number>((resolve) => {
    cluster.on("exit", () => {
      if (stopping && Object.keys(cluster.workers ?? {}).length === 0) resolve(0);
    });
  });
}

function status(): number {
  const config = loadConfig();
  const db = openDb(config.dbPath);
  let addrTip: number | null = null;
  let peers: { connections: number; at: number } | null = null;
  if (existsSync(config.addrDbPath)) {
    const addr = openAddrDb(config.addrDbPath, { readonly: true });
    const reader = new AddrReader(addr);
    addrTip = reader.tip()?.height ?? null;
    peers = reader.peers();
    addr.close();
  }
  try {
    const tip = lastBlock(db);
    console.log(
      stringifyJson({
        addrindex_db: config.addrDbPath,
        addrindex_last_block: addrTip,
        monacoin_peers: peers?.connections ?? null,
        monacoin_peers_at: peers === null ? null : Math.floor(peers.at / 1000),
        network: getMeta(db, "network"),
        db: config.dbPath,
        schema_version: SCHEMA_VERSION,
        last_block: tip?.block_index ?? null,
        last_block_hash: tip?.block_hash ?? null,
        last_block_time: tip?.block_time ?? null,
      }),
    );
    return 0;
  } finally {
    db.close();
  }
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  switch (command) {
    case "version":
      console.log(version());
      return 0;
    case "config":
      console.log(stringifyJson(redactConfig(loadConfig())));
      return 0;
    case "index":
      return index();
    case "reindex":
      return reindex(args);
    case "addrindex":
      return addrindex();
    case "thumbs-worker":
      return thumbsWorker();
    case "status":
      return status();
    case "serve":
      return serve();
    default:
      console.error(USAGE);
      return command === undefined || command === "help" || command === "--help" ? 0 : 1;
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  return (
    entry !== undefined && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  );
}

if (isEntryPoint()) {
  process.exitCode = await main(process.argv.slice(2));
}
