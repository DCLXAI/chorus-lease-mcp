#!/usr/bin/env node
// Hard PreToolUse Enforcement Hook for Claude Code, Codex CLI, and custom agent harnesses.
// Enforces CHORUS non-expired leases, commit-before-write, and Online Safe Binding Theorem!
// Exit 0 = ALLOW, Exit 2 = HARD BLOCK (with structured JSON reason on stderr).

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { FileStore } from "../src/store/file-store.mjs";
import { ChorusLeaseBroker } from "../src/broker/lease-broker.mjs";

function parseArgs(argv) {
  const opts = {
    statePath: process.env.CHORUS_STATE_PATH || resolve(process.cwd(), ".chorus", "state.json"),
    agentId: process.env.CHORUS_AGENT_ID || null,
    leaseToken: process.env.CHORUS_LEASE_TOKEN || null,
    prefix: process.env.CHORUS_RESOURCE_PREFIX ?? "file:",
    cwd: process.cwd(),
    strict: false,
    autoCommit: false,
    requireTokens: process.env.CHORUS_REQUIRE_TOKENS === "1" || process.env.CHORUS_REQUIRE_TOKENS === "true",
    explicitResource: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if ((a === "--state" || a === "-s") && argv[i + 1]) opts.statePath = resolve(argv[++i]);
    else if ((a === "--agent" || a === "-a") && argv[i + 1]) opts.agentId = argv[++i];
    else if ((a === "--token" || a === "-t") && argv[i + 1]) opts.leaseToken = argv[++i];
    else if (a === "--prefix" && argv[i + 1] !== undefined) opts.prefix = argv[++i];
    else if (a === "--cwd" && argv[i + 1]) opts.cwd = resolve(argv[++i]);
    else if (a === "--resource" && argv[i + 1]) opts.explicitResource = argv[++i];
    else if (a === "--strict") opts.strict = true;
    else if (a === "--auto-commit") opts.autoCommit = true;
    else if (a === "--require-tokens") opts.requireTokens = true;
    else if (a === "--help" || a === "-h") {
      process.stderr.write(
        "Usage: chorus-hook [--state <path>] [--agent <id>] [--token <tok>] [--resource <id>] [--prefix file:] [--auto-commit] [--strict] [--require-tokens]\n"
      );
      process.exit(0);
    }
  }
  return opts;
}

function canonicalizeAbsPath(absPath) {
  try {
    if (existsSync(absPath)) return realpathSync(absPath);
    const parent = dirname(absPath);
    if (existsSync(parent)) return join(realpathSync(parent), basename(absPath));
  } catch {}
  return absPath;
}

function normalizePathResource(rawPath, cwd, prefix) {
  const realCwd = canonicalizeAbsPath(cwd);
  const abs = canonicalizeAbsPath(resolve(realCwd, rawPath));
  let rel = relative(realCwd, abs).replace(/\\/g, "/");
  if (!rel || rel.startsWith("..")) rel = abs.replace(/\\/g, "/");
  return `${prefix}${rel}`;
}

function extractTargetResources(payload, opts) {
  if (opts.explicitResource) return [opts.explicitResource];
  const input = (payload && (payload.tool_input || payload.arguments || payload.input)) || {};
  const targets = [];

  // Explicit resourceId / resourceIds fields (e.g., GPU, port, DB tools)
  if (typeof input.resourceId === "string" && input.resourceId.length > 0) {
    targets.push(input.resourceId);
  }
  if (Array.isArray(input.resourceIds)) {
    for (const r of input.resourceIds) {
      if (typeof r === "string" && r.length > 0) targets.push(r);
    }
  }

  // Common coding-agent file edit fields (Claude Code / Codex / Antigravity)
  const pathKeys = ["file_path", "path", "Path", "TargetFile", "target_file", "filename"];
  for (const key of pathKeys) {
    if (typeof input[key] === "string" && input[key].length > 0) {
      targets.push(normalizePathResource(input[key], opts.cwd, opts.prefix));
    }
  }

  return Array.from(new Set(targets));
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  let stdinText = "";
  try {
    stdinText = readFileSync(0, "utf8").trim();
  } catch {}

  let payload = {};
  if (stdinText) {
    try {
      payload = JSON.parse(stdinText);
    } catch {
      process.stderr.write(JSON.stringify({ allowed: false, code: "INVALID_HOOK_JSON", reason: "Hook stdin was not valid JSON" }) + "\n");
      process.exit(2);
    }
  }

  const agentId = opts.agentId || payload.agent_id || payload.session_id || payload.agentId;
  const leaseToken = opts.leaseToken || payload.lease_token || payload.leaseToken || null;
  const targets = extractTargetResources(payload, opts);

  if (targets.length === 0) {
    // Non-resource tool call (e.g., pure search/read): allow
    process.exit(0);
  }

  if (!agentId) {
    process.stderr.write(JSON.stringify({
      allowed: false,
      code: "MISSING_AGENT_ID",
      reason: "Provide --agent <id>, CHORUS_AGENT_ID, or session_id in hook stdin JSON",
    }) + "\n");
    process.exit(2);
  }

  const store = new FileStore(opts.statePath);
  const broker = new ChorusLeaseBroker({ store, requireTokens: opts.requireTokens });

  // P0-3: Reject multi-resource tool calls atomically up front (unit-demand lease binds at most 1 managed resource)
  if (targets.length > 1) {
    process.stderr.write(JSON.stringify({
      allowed: false,
      code: "MULTI_RESOURCE_UNSUPPORTED",
      reason: "A single tool call cannot atomically access multiple distinct managed resources under CHORUS v0.1 unit-demand leases",
      agentId,
      resources: targets,
    }, null, 2) + "\n");
    process.exit(2);
  }

  const resourceId = targets[0];
  const decision = broker.authorizeToolAccess({
    agentId,
    resourceId,
    leaseToken,
    strict: opts.strict,
    autoCommit: opts.autoCommit,
  });
  if (!decision.allowed) {
    process.stderr.write(JSON.stringify({ ...decision, agentId, resourceId }, null, 2) + "\n");
    process.exit(2);
  }

  process.exit(0);
}

main();
