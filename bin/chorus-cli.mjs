#!/usr/bin/env node
// CHORUS Operator CLI: init, register, status, sensitivity, config, dashboard, bench, verify-token
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { FileStore } from "../src/store/file-store.mjs";
import { ChorusLeaseBroker } from "../src/broker/lease-broker.mjs";
import { startDashboardServer } from "../src/dashboard/server.mjs";
import { checkSafety, solveMaxDeficit, computeSensitivityMap, solveMinCostMatching } from "../src/core/solver.mjs";

const args = process.argv.slice(2);
let statePath = process.env.CHORUS_STATE_PATH || resolve(process.cwd(), ".chorus", "state.json");
let port = 4173;
let delta = 1;
let requireTokens = process.env.CHORUS_REQUIRE_TOKENS === "1" || process.env.CHORUS_REQUIRE_TOKENS === "true";
const positional = [];

for (let i = 0; i < args.length; i++) {
  if ((args[i] === "--state" || args[i] === "-s") && args[i + 1]) {
    statePath = resolve(args[++i]);
  } else if ((args[i] === "--port" || args[i] === "-p") && args[i + 1]) {
    port = Number(args[++i]);
  } else if (args[i] === "--delta" && args[i + 1]) {
    delta = Number(args[++i]);
  } else if (args[i] === "--require-tokens") {
    requireTokens = true;
  } else {
    positional.push(args[i]);
  }
}

const cmd = positional[0] || "help";

function parseResourceToken(tok) {
  // Format: id[=cap][@cost=N][@paths=g1,g2]
  const parts = tok.split("@");
  const main = parts[0];
  const eqIdx = main.lastIndexOf("=");
  const id = eqIdx === -1 ? main : main.slice(0, eqIdx);
  const capacity = eqIdx === -1 ? 1 : Number(main.slice(eqIdx + 1));
  const spec = { id, capacity };
  for (let i = 1; i < parts.length; i++) {
    if (parts[i].startsWith("cost=")) spec.cost = Number(parts[i].slice(5));
    else if (parts[i].startsWith("paths=")) spec.paths = parts[i].slice(6).split(",").filter(Boolean);
  }
  return spec;
}

if (cmd === "config") {
  const target = (positional[1] || "claude").toLowerCase();
  if (target === "claude") {
    console.log(JSON.stringify({
      mcpServers: {
        "chorus-lease": {
          command: "npx",
          args: ["-y", "github:DCLXAI/chorus-lease-mcp", "--state", ".chorus/state.json"],
        },
      },
      hooks: {
        PreToolUse: [
          {
            matcher: "Edit|Write|MultiEdit",
            hooks: [
              {
                type: "command",
                command: "npx -y --package=github:DCLXAI/chorus-lease-mcp chorus-hook --state .chorus/state.json --auto-commit",
              },
            ],
          },
        ],
      },
    }, null, 2));
  } else if (target === "codex") {
    console.log(
      "[mcp_servers.chorus_lease]\n" +
      "command = \"npx\"\n" +
      "args = [\"-y\", \"github:DCLXAI/chorus-lease-mcp\", \"--state\", \".chorus/state.json\"]\n"
    );
  } else {
    console.log(JSON.stringify({
      mcpServers: {
        "chorus-lease": {
          command: "npx",
          args: ["-y", "github:DCLXAI/chorus-lease-mcp", "--state", ".chorus/state.json"],
        },
      },
    }, null, 2));
  }
  process.exit(0);
}

if (cmd === "bench") {
  const s9Res = Array.from({ length: 250 }, (_, i) => ({ id: `R${i}`, capacity: 2, cost: i % 7 }));
  const s9Grants = Array.from({ length: 200 }, (_, u) => ({
    userId: `U${u}`,
    options: [
      { name: "a", resources: [`R${u}`, `R${u + 1}`] },
      { name: "b", resources: [`R${u + 2}`, `R${u + 3}`] },
      { name: "c", resources: [`R${u + 4}`, `R${u + 5}`] },
    ],
  }));

  const t1 = performance.now();
  const rDec = checkSafety(s9Res, s9Grants);
  const dtDec = performance.now() - t1;

  const t2 = performance.now();
  const rOpt = solveMaxDeficit(s9Res, s9Grants);
  const dtOpt = performance.now() - t2;

  const t3 = performance.now();
  const rSens = computeSensitivityMap(s9Res, s9Grants, { delta: 1 });
  const dtSens = performance.now() - t3;

  const committed = s9Grants.map((g) => ({ userId: g.userId, resources: g.options[0].resources }));
  const t4 = performance.now();
  const rSettle = solveMinCostMatching(s9Res, committed);
  const dtSettle = performance.now() - t4;

  console.log("CHORUS v0.2.0 Benchmark (S9: 250 resources x cap 2, 200 agents x 3 options = 2.66e95 profiles)");
  console.log(`  checkSafety()          : safe=${rDec.safe} in ${dtDec.toFixed(2)} ms`);
  console.log(`  solveMaxDeficit()      : slack=${rOpt.slack} in ${dtOpt.toFixed(2)} ms`);
  console.log(`  computeSensitivityMap(): ${rSens.criticalSpofs.length} SPOFs (R4..R200) in ${dtSens.toFixed(2)} ms`);
  console.log(`  solveMinCostMatching() : matched=${rSettle.matched}, totalCost=${rSettle.totalCost} in ${dtSettle.toFixed(2)} ms`);
  process.exit(0);
}

const store = new FileStore(statePath);
const broker = new ChorusLeaseBroker({ store, requireTokens });

switch (cmd) {
  case "init": {
    store.getSecretHex();
    const snap = broker.getStateSnapshot();
    console.log(JSON.stringify({ initialized: true, statePath, stateVersion: snap.stateVersion }, null, 2));
    break;
  }
  case "register": {
    const specs = positional.slice(1).map(parseResourceToken);
    if (specs.length === 0) {
      console.error("Usage: chorus-cli register <id>[=<cap>][@cost=<n>][@paths=<g1,g2>] ...");
      process.exit(1);
    }
    console.log(JSON.stringify(broker.registerResources(specs), null, 2));
    break;
  }
  case "status":
  case "analyze": {
    console.log(JSON.stringify(broker.analyzeSafety(), null, 2));
    break;
  }
  case "sensitivity": {
    console.log(JSON.stringify(broker.sensitivityMap({ delta }), null, 2));
    break;
  }
  case "dashboard": {
    const srv = await startDashboardServer(broker, { host: "127.0.0.1", port, statePath });
    console.log(`CHORUS Live Dashboard running at ${srv.url} (watching ${statePath})`);
    console.log("Press Ctrl+C to stop.");
    process.on("SIGINT", async () => { await srv.close(); process.exit(0); });
    process.on("SIGTERM", async () => { await srv.close(); process.exit(0); });
    break;
  }
  case "verify-token": {
    const token = positional[1];
    if (!token) {
      console.error("Usage: chorus-cli verify-token <leaseToken>");
      process.exit(1);
    }
    console.log(JSON.stringify(broker.verifyToken(token), null, 2));
    break;
  }
  default: {
    console.log(
      "CHORUS CLI v0.2.0 — Option-Set Capability Lease Operator Tool\n\n" +
      "Commands:\n" +
      "  chorus-cli init [--state <path>]                                   Initialize .chorus state & HMAC key\n" +
      "  chorus-cli register <id>[=<cap>][@cost=<n>][@paths=<g1,g2>] ...    Register managed resources/glob bundles\n" +
      "  chorus-cli status                                                  Show active leases, exact slack & safety\n" +
      "  chorus-cli sensitivity [--delta <n>]                               Run SPOF sensitivity map across all resources\n" +
      "  chorus-cli dashboard [--port 4173] [--state <path>]                Launch live localhost SSE visualizer\n" +
      "  chorus-cli config <claude|codex|mcp>                               Print ready-to-paste client config\n" +
      "  chorus-cli bench                                                   Run reproducible solver benchmarks\n" +
      "  chorus-cli verify-token <token>                                    Verify HMAC-signed capability lease token\n"
    );
  }
}
