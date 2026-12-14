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
    const tail = [];
    let cur = absPath;
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) break;
      tail.unshift(basename(cur));
      cur = parent;
      if (existsSync(cur)) {
        return join(realpathSync(cur), ...tail);
      }
    }
  } catch {}
  return absPath;
}

function normalizeRelativePosix(rawPath, cwd) {
  const realCwd = canonicalizeAbsPath(cwd);
  const abs = canonicalizeAbsPath(resolve(realCwd, rawPath));
  let rel = relative(realCwd, abs).replace(/\\/g, "/");
  if (!rel || rel.startsWith("..")) rel = abs.replace(/\\/g, "/");
  return rel;
}

function extractRawTargets(payload, opts) {
  if (opts.explicitResource) return { explicitIds: [opts.explicitResource], relPaths: [] };
  const input = (payload && (payload.tool_input || payload.arguments || payload.input)) || {};
  const explicitIds = [];
  const relPaths = [];

  if (typeof input.resourceId === "string" && input.resourceId.length > 0) {
    explicitIds.push(input.resourceId);
  }
  if (Array.isArray(input.resourceIds)) {
    for (const r of input.resourceIds) {
      if (typeof r === "string" && r.length > 0) explicitIds.push(r);
    }
  }

  const pathKeys = ["file_path", "path", "Path", "TargetFile", "target_file", "filename"];
  for (const key of pathKeys) {
    if (typeof input[key] === "string" && input[key].length > 0) {
      relPaths.push(normalizeRelativePosix(input[key], opts.cwd));
    }
  }
  const arrayKeys = ["files", "paths", "file_paths", "edits"];
  for (const key of arrayKeys) {
    if (Array.isArray(input[key])) {
      for (const item of input[key]) {
        if (typeof item === "string" && item.length > 0) {
          relPaths.push(normalizeRelativePosix(item, opts.cwd));
        } else if (item && typeof item === "object") {
          for (const pk of pathKeys) {
            if (typeof item[pk] === "string" && item[pk].length > 0) {
              relPaths.push(normalizeRelativePosix(item[pk], opts.cwd));
            }
          }
        }
      }
    }
  }

  return {
    explicitIds: Array.from(new Set(explicitIds)),
    relPaths: Array.from(new Set(relPaths)),
  };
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
  const { explicitIds, relPaths } = extractRawTargets(payload, opts);

  if (explicitIds.length === 0 && relPaths.length === 0) {
    process.exit(0);
  }

  // Fast-path for global PreToolUse hooks: if workspace has not initialized .chorus/state.json
  // and --strict is not set, allow immediately without creating an empty .chorus/ directory.
  if (!opts.strict && !existsSync(opts.statePath)) {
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

  // Atomic TOCTOU-free resolution + glob matching + multi-resource fail-closed + Online Safe Binding
  const decision = broker.authorizeHookTargets({
    agentId,
    explicitIds,
    relPaths,
    prefix: opts.prefix,
    leaseToken,
    strict: opts.strict,
    autoCommit: opts.autoCommit,
  });
  if (!decision.allowed) {
    process.stderr.write(JSON.stringify({ ...decision, agentId }, null, 2) + "\n");
    process.exit(2);
  }

  process.exit(0);
}

main();
