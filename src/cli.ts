#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig, redactConfig } from "./shared/config.ts";
import { stringifyJson } from "./shared/json.ts";

const USAGE = `usage: monapablock <command>

commands:
  index     follow counterparty-core and build the aggregate database
  serve     serve the counterblock-compatible API, the /v2 proxy, Esplora and the UI
  config    print the effective configuration (secrets masked)
  version   print the version

settings are read from MB_* environment variables (see README.md)`;

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  };
  return pkg.version;
}

export async function main(argv: string[]): Promise<number> {
  const [command] = argv;
  switch (command) {
    case "version":
      console.log(version());
      return 0;
    case "config":
      console.log(stringifyJson(redactConfig(loadConfig())));
      return 0;
    case "index":
    case "serve":
      console.error(`monapablock ${command}: not implemented yet`);
      return 2;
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
