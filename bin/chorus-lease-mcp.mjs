#!/usr/bin/env node
// CHORUS Option-Set Capability Lease MCP Server (stdio JSON-RPC 2.0)
import { resolve } from "node:path";
import { FileStore } from "../src/store/file-store.mjs";
import { ChorusLeaseBroker } from "../src/broker/lease-broker.mjs";
import { ChorusMcpServer } from "../src/mcp/server.mjs";

function parseArgs(argv) {
  const opts = {
    statePath: process.env.CHORUS_STATE_PATH || resolve(process.cwd(), ".chorus", "state.json"),
    defaultTtlMs: Number(process.env.CHORUS_DEFAULT_TTL_MS || 10 * 60 * 1000),
    requireTokens: process.env.CHORUS_REQUIRE_TOKENS === "1" || process.env.CHORUS_REQUIRE_TOKENS === "true",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--state" || arg === "-s") && argv[i + 1]) {
      opts.statePath = resolve(argv[++i]);
    } else if (arg === "--default-ttl" && argv[i + 1]) {
      opts.defaultTtlMs = Number(argv[++i]);
    } else if (arg === "--require-tokens") {
      opts.requireTokens = true;
    } else if (arg === "--help" || arg === "-h") {
      process.stderr.write(
        "Usage: chorus-lease-mcp [--state <path>] [--default-ttl <ms>] [--require-tokens]\n" +
        "Runs the CHORUS Option-Set Capability Lease MCP server over stdio.\n"
      );
      process.exit(0);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const store = new FileStore(opts.statePath);
const broker = new ChorusLeaseBroker({
  store,
  defaultTtlMs: opts.defaultTtlMs,
  requireTokens: opts.requireTokens,
});
const server = new ChorusMcpServer(broker);
server.startStdio(process.stdin, process.stdout);
