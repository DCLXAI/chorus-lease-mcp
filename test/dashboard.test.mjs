import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

import { ChorusLeaseBroker } from "../src/broker/lease-broker.mjs";
import { FileStore, MemoryStore } from "../src/store/file-store.mjs";
import { startDashboardServer } from "../src/dashboard/server.mjs";

function httpRequest(urlStr, { method = "GET", headers = {}, body = null } = {}) {
  return new Promise((resolvePromise, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolvePromise({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test("Live localhost Dashboard serves UI, REST APIs, SSE stream updates, and enforces localhost/CSRF/size guards", async () => {
  const broker = new ChorusLeaseBroker({ store: new MemoryStore() });
  const srv = await startDashboardServer(broker, { host: "127.0.0.1", port: 0 });

  try {
    // 1. Serve HTML dashboard with CSP & nosniff headers
    const htmlRes = await httpRequest(`${srv.url}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.text.includes("CHORUS Live Capability Lease Dashboard"));
    assert.equal(htmlRes.headers["x-content-type-options"], "nosniff");
    assert.ok(htmlRes.headers["content-security-policy"]);

    // 2. Open SSE stream and collect initial frame + live mutation frame
    const sseFrames = [];
    const sseDone = new Promise((resolvePromise, reject) => {
      const u = new URL(`${srv.url}/api/events`);
      const timer = setTimeout(() => {
        req.destroy();
        reject(new Error(`Timed out waiting for 2 SSE frames; received ${sseFrames.length}`));
      }, 4000);
      const req = http.get({ hostname: u.hostname, port: u.port, path: u.pathname }, (res) => {
        assert.equal(res.statusCode, 200);
        let buf = "";
        res.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          const parts = buf.split("\n\n");
          buf = parts.pop();
          for (const frame of parts) {
            if (frame.startsWith("data: ")) {
              sseFrames.push(JSON.parse(frame.slice(6)));
              if (sseFrames.length >= 2) {
                clearTimeout(timer);
                req.destroy();
                resolvePromise();
              }
            }
          }
        });
      });
      req.on("error", (e) => {
        clearTimeout(timer);
        if (sseFrames.length >= 2) resolvePromise();
        else reject(e);
      });
    });

    // Wait briefly for initial SSE frame then mutate via POST /api/register
    await new Promise((r) => setTimeout(r, 80));
    const regRes = await httpRequest(`${srv.url}/api/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        resources: [
          { id: "gpu:0", capacity: 1, cost: 2 },
          { id: "gpu:1", capacity: 1, cost: 5 },
        ],
      }),
    });
    assert.equal(regRes.status, 200);
    await sseDone;
    assert.equal(sseFrames[0].analysis.resources.length, 0);
    assert.equal(sseFrames[1].analysis.resources.length, 2);

    // 3. Reserve + Commit + Settle via Dashboard API
    const revRes = await httpRequest(`${srv.url}/api/reserve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agentId: "dash-agent",
        options: [{ name: "any", resources: ["gpu:0", "gpu:1"] }],
      }),
    });
    assert.equal(revRes.status, 200);
    const revData = JSON.parse(revRes.text);
    assert.equal(revData.admitted, true);

    const settleRes = await httpRequest(`${srv.url}/api/settle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ preview: false, optimizeCost: true }),
    });
    assert.equal(settleRes.status, 200);
    const settleData = JSON.parse(settleRes.text);
    assert.equal(settleData.assignments["dash-agent"], "gpu:0");
    assert.equal(settleData.totalCost, 2);

    // 4. Security guards: Reject cross-origin POST, cross-site Sec-Fetch-Site, non-JSON POST, bad Host header, and >64KB payload
    const csrfRes = await httpRequest(`${srv.url}/api/settle`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
      },
      body: "{}",
    });
    assert.equal(csrfRes.status, 403);

    const fetchSiteRes = await httpRequest(`${srv.url}/api/settle`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "cross-site",
      },
      body: "{}",
    });
    assert.equal(fetchSiteRes.status, 403);

    const formCtRes = await httpRequest(`${srv.url}/api/settle`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });
    assert.equal(formCtRes.status, 415);

    const hostRes = await httpRequest(`${srv.url}/api/state`, {
      method: "GET",
      headers: { Host: "evil.example:4173" },
    });
    assert.equal(hostRes.status, 403);

    const hugeRes = await httpRequest(`${srv.url}/api/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(70 * 1024) }),
    });
    assert.equal(hugeRes.status, 413);

    // 5. Coherent snapshot metadata (stateVersion + evaluatedAt shared by analysis & sensitivity)
    const stateRes = await httpRequest(`${srv.url}/api/state`);
    assert.equal(stateRes.status, 200);
    const snap = JSON.parse(stateRes.text);
    assert.equal(snap.stateVersion, snap.analysis.stateVersion);
    assert.equal(snap.stateVersion, snap.sensitivity.stateVersion);
    assert.equal(typeof snap.evaluatedAt, "number");
  } finally {
    await srv.close();
  }
});

test("chorus-cli supports init, register (@cost/@paths), sensitivity, config, and bench", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "chorus-cli-"));
  const statePath = join(tmpDir, "state.json");
  const cliBin = fileURLToPath(new URL("../bin/chorus-cli.mjs", import.meta.url));

  try {
    const rInit = spawnSync(process.execPath, [cliBin, "--state", statePath, "init"], { encoding: "utf8" });
    assert.equal(rInit.status, 0);
    assert.equal(JSON.parse(rInit.stdout).initialized, true);

    const rReg = spawnSync(
      process.execPath,
      [cliBin, "--state", statePath, "register", "module:auth=1@cost=3@paths=src/auth/**", "gpu:h100=2@cost=10"],
      { encoding: "utf8" }
    );
    assert.equal(rReg.status, 0);
    assert.equal(JSON.parse(rReg.stdout).totalResources, 2);

    const store = new FileStore(statePath);
    const snap = store.read();
    const authRes = snap.resources.find((r) => r.id === "module:auth");
    assert.equal(authRes.cost, 3);
    assert.deepEqual(authRes.paths, ["src/auth/**"]);

    const rSens = spawnSync(process.execPath, [cliBin, "--state", statePath, "sensitivity", "--delta", "1"], { encoding: "utf8" });
    assert.equal(rSens.status, 0);
    assert.equal(JSON.parse(rSens.stdout).safe, true);

    const rClaude = spawnSync(process.execPath, [cliBin, "config", "claude"], { encoding: "utf8" });
    assert.equal(rClaude.status, 0);
    assert.ok(JSON.parse(rClaude.stdout).mcpServers["chorus-lease"]);

    const rCodex = spawnSync(process.execPath, [cliBin, "config", "codex"], { encoding: "utf8" });
    assert.equal(rCodex.status, 0);
    assert.ok(rCodex.stdout.includes("[mcp_servers.chorus_lease]"));

    const rBench = spawnSync(process.execPath, [cliBin, "bench"], { encoding: "utf8" });
    assert.equal(rBench.status, 0);
    assert.ok(rBench.stdout.includes("197 SPOFs"));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
