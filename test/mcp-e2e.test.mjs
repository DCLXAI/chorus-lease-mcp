import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";

test("MCP stdio server end-to-end JSON-RPC 2.0 multi-agent workflow", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "chorus-mcp-"));
  const statePath = join(tmpDir, "state.json");
  const binPath = resolve("bin/chorus-lease-mcp.mjs");

  const child = spawn(process.execPath, [binPath, "--state", statePath], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pending = new Map();
  let nextId = 1;
  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    const resolver = pending.get(msg.id);
    if (resolver) {
      pending.delete(msg.id);
      resolver(msg);
    }
  });

  function rpc(method, params) {
    const id = nextId++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`RPC timeout on ${method}`)), 5000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        res(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  try {
    // 1. Initialize handshake
    const init = await rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.equal(init.result.serverInfo.name, "chorus-lease-mcp");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    // 2. List tools & resources
    const tools = await rpc("tools/list", {});
    assert.equal(tools.result.tools.length, 12);
    const resources = await rpc("resources/list", {});
    assert.equal(resources.result.resources.length, 3);

    // 3. Register GPU resources
    const reg = await rpc("tools/call", {
      name: "chorus_register_resources",
      arguments: {
        resources: [
          { id: "gpu:h100-0", capacity: 1, tags: ["fast"] },
          { id: "gpu:h100-1", capacity: 1, tags: ["fast"] },
          { id: "gpu:a100-0", capacity: 1, tags: ["budget"] },
        ],
      },
    });
    assert.equal(reg.result.isError, false);
    assert.equal(reg.result.structuredContent.totalResources, 3);

    // 4. Reserve overlapping option-set leases for agent-1 & agent-2
    const r1 = await rpc("tools/call", {
      name: "chorus_reserve_lease",
      arguments: {
        agentId: "agent-1",
        options: [
          { name: "fast", resources: ["gpu:h100-0", "gpu:h100-1"] },
          { name: "mixed", resources: ["gpu:h100-1", "gpu:a100-0"] },
        ],
      },
    });
    assert.equal(r1.result.structuredContent.admitted, true);
    const tok1 = r1.result.structuredContent.leaseToken;
    assert.ok(tok1.startsWith("cl1."));

    const r2 = await rpc("tools/call", {
      name: "chorus_reserve_lease",
      arguments: {
        agentId: "agent-2",
        options: [
          { name: "fast", resources: ["gpu:h100-0", "gpu:h100-1"] },
          { name: "mixed", resources: ["gpu:h100-1", "gpu:a100-0"] },
        ],
      },
    });
    assert.equal(r2.result.structuredContent.admitted, true);

    // 5. Agent-3 requests conflicting options -> rejected with witness + safeSubset!
    const r3 = await rpc("tools/call", {
      name: "chorus_reserve_lease",
      arguments: {
        agentId: "agent-3",
        options: [
          { name: "fast", resources: ["gpu:h100-0", "gpu:h100-1"] },
          { name: "any", resources: ["gpu:h100-0", "gpu:h100-1", "gpu:a100-0"] },
        ],
      },
    });
    assert.equal(r3.result.structuredContent.admitted, false);
    assert.deepEqual(r3.result.structuredContent.safeSubset, ["any"]);

    // 6. Commit choices & finalize settlement
    await rpc("tools/call", {
      name: "chorus_commit_choice",
      arguments: { agentId: "agent-1", optionName: "fast", leaseToken: tok1 },
    });
    await rpc("tools/call", {
      name: "chorus_commit_choice",
      arguments: { agentId: "agent-2", optionName: "fast" },
    });
    const settled = await rpc("tools/call", {
      name: "chorus_settle",
      arguments: { preview: false },
    });
    assert.equal(settled.result.structuredContent.settled, true);
    assert.notEqual(
      settled.result.structuredContent.assignments["agent-1"],
      settled.result.structuredContent.assignments["agent-2"]
    );

    // 7. Read live MCP resources
    const analysisRes = await rpc("resources/read", { uri: "chorus://analysis" });
    const parsedAnalysis = JSON.parse(analysisRes.result.contents[0].text);
    assert.equal(parsedAnalysis.safe, true);
    assert.equal(parsedAnalysis.leaseCounts.BOUND, 2);
  } finally {
    child.stdin.end();
    child.kill();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
