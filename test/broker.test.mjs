import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";

import { ChorusLeaseBroker } from "../src/broker/lease-broker.mjs";
import { FileStore, MemoryStore } from "../src/store/file-store.mjs";
import { matchGlob } from "../src/broker/glob.mjs";

test("full option-set lease lifecycle, HMAC verification, tamper rejection, and safeSubset", () => {
  let fakeNow = 1_700_000_000_000;
  const broker = new ChorusLeaseBroker({ store: new MemoryStore(), clock: () => fakeNow });

  broker.registerResources(["A", "B", "C", "D"]);

  const lAlice = broker.reserveLease("alice", [
    { name: "window", resources: ["A", "B"] },
    { name: "front", resources: ["B", "C"] },
  ], { ttlMs: 60_000 });
  assert.equal(lAlice.admitted, true);
  assert.equal(broker.verifyToken(lAlice.leaseToken).valid, true);
  assert.equal(broker.verifyToken(lAlice.leaseToken + "tamper").valid, false);

  const lBob = broker.reserveLease("bob", [
    { name: "window", resources: ["A", "B"] },
    { name: "aisle", resources: ["C", "D"] },
  ], { ttlMs: 60_000 });
  assert.equal(lBob.admitted, true);

  // Charlie requesting window + aisle triggers hidden 3-way collision on {A,B}
  const lCharlieBad = broker.reserveLease("charlie", [
    { name: "window", resources: ["A", "B"] },
    { name: "aisle", resources: ["C", "D"] },
    { name: "any", resources: ["A", "B", "C", "D"] },
  ]);
  assert.equal(lCharlieBad.admitted, false);
  assert.equal(lCharlieBad.witness.demand, 3);
  assert.equal(lCharlieBad.witness.capacity, 2);
  assert.deepEqual(lCharlieBad.safeSubset, ["aisle", "any"]);

  // Unilateral revocation of active offline lease MUST fail!
  assert.throws(() => broker.revokeLease({ leaseId: lBob.leaseId }), /returnLease/);

  // Explicit return -> revoke succeeds and frees capacity!
  broker.returnLease({ leaseId: lBob.leaseId, leaseToken: lBob.leaseToken });
  broker.revokeLease({ leaseId: lBob.leaseId });

  // Now Charlie's full option set IS safely admitted!
  const lCharlieOk = broker.reserveLease("charlie", [
    { name: "window", resources: ["A", "B"] },
    { name: "aisle", resources: ["C", "D"] },
  ], { ttlMs: 60_000 });
  assert.equal(lCharlieOk.admitted, true);

  // Offline commitments + zero-cancellation settlement
  broker.commitChoice({ leaseId: lAlice.leaseId, optionName: "window", leaseToken: lAlice.leaseToken });
  broker.commitChoice({ leaseId: lCharlieOk.leaseId, optionName: "window", leaseToken: lCharlieOk.leaseToken });
  const settled = broker.settle({ preview: false });
  assert.equal(settled.settled, true);
  assert.notEqual(settled.assignments.alice, settled.assignments.charlie);
  assert.ok(["A", "B"].includes(settled.assignments.alice));
  assert.ok(["A", "B"].includes(settled.assignments.charlie));

  // Complete leases & verify TTL expiration
  broker.completeLease({ leaseId: lAlice.leaseId });
  fakeNow += 120_000;
  assert.equal(broker.verifyToken(lCharlieOk.leaseToken).expired, true);
  const snap = broker.analyzeSafety();
  assert.equal(snap.activeLeases.length, 0);
});

test("Online Safe Binding Theorem prevents premature binding collision (P0-1)", () => {
  const broker = new ChorusLeaseBroker({ store: new MemoryStore() });
  broker.registerResources(["A", "B"]);

  broker.reserveLease("alice", [
    { name: "onlyA", resources: ["A"] },
    { name: "onlyB", resources: ["B"] },
  ]);
  broker.reserveLease("bob", [
    { name: "any", resources: ["A", "B"] },
  ]);

  // Bob trying to write A before Alice commits MUST BE BLOCKED!
  const bobEarly = broker.authorizeToolAccess({ agentId: "bob", resourceId: "A", autoCommit: true });
  assert.equal(bobEarly.allowed, false);
  assert.equal(bobEarly.code, "PREMATURE_BINDING_CONFLICT");

  // Alice commits to onlyA and binds to A -> ALLOWED!
  broker.commitChoice({ agentId: "alice", optionName: "onlyA" });
  const aliceBind = broker.authorizeToolAccess({ agentId: "alice", resourceId: "A" });
  assert.equal(aliceBind.allowed, true);
  assert.equal(aliceBind.boundResource, "A");

  // Now Bob trying A is blocked (capacity exhausted), while Bob trying B is ALLOWED!
  const bobA = broker.authorizeToolAccess({ agentId: "bob", resourceId: "A", autoCommit: true });
  assert.equal(bobA.allowed, false);
  const bobB = broker.authorizeToolAccess({ agentId: "bob", resourceId: "B", autoCommit: true });
  assert.equal(bobB.allowed, true);
  assert.equal(bobB.boundResource, "B");
});

test("requireTokens enforces HMAC capability tokens and rejects stale pre-renewal tokenEpoch", () => {
  let fakeNow = 1_700_000_000_000;
  const broker = new ChorusLeaseBroker({
    store: new MemoryStore(),
    clock: () => fakeNow,
    requireTokens: true,
  });
  broker.registerResources(["A", "B"]);

  const l = broker.reserveLease("alice", [
    { name: "onlyA", resources: ["A"] },
    { name: "onlyB", resources: ["B"] },
  ], { ttlMs: 30_000 });

  // Missing token rejected
  assert.throws(() => broker.commitChoice({ leaseId: l.leaseId, optionName: "onlyA" }), /Missing required leaseToken/);

  // Renew lease -> bumps tokenEpoch; old token MUST be rejected!
  fakeNow += 10_000;
  const renewed = broker.renewLease({ leaseId: l.leaseId, leaseToken: l.leaseToken, ttlMs: 60_000 });
  assert.throws(
    () => broker.commitChoice({ leaseId: l.leaseId, optionName: "onlyA", leaseToken: l.leaseToken }),
    /Stale leaseToken/
  );

  // Fresh renewed token succeeds!
  const committed = broker.commitChoice({ leaseId: l.leaseId, optionName: "onlyA", leaseToken: renewed.leaseToken });
  assert.equal(committed.status, "CHOSEN");

  // Hook authorization without token fails, with renewed token succeeds!
  const noTok = broker.authorizeToolAccess({ agentId: "alice", resourceId: "A" });
  assert.equal(noTok.allowed, false);
  assert.equal(noTok.code, "INVALID_TOKEN");

  const okTok = broker.authorizeToolAccess({ agentId: "alice", resourceId: "A", leaseToken: renewed.leaseToken });
  assert.equal(okTok.allowed, true);
});

test("FileStore multi-process atomic lock prevents race conditions across 8 parallel processes", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "chorus-conc-"));
  const statePath = join(tmpDir, "state.json");
  try {
    const store = new FileStore(statePath);
    const broker = new ChorusLeaseBroker({ store });
    // Only 3 total capacity across A, B, C -> at most 3 of 8 competing processes can be admitted!
    broker.registerResources(["A", "B", "C"]);

    const workerCode = `
      import { FileStore, ChorusLeaseBroker } from ${JSON.stringify(new URL("../src/index.mjs", import.meta.url).href)};
      const store = new FileStore(process.argv[1]);
      const broker = new ChorusLeaseBroker({ store });
      const res = broker.reserveLease(process.argv[2], [
        { name: "ab", resources: ["A", "B"] },
        { name: "bc", resources: ["B", "C"] }
      ]);
      process.stdout.write(JSON.stringify({ agent: process.argv[2], admitted: res.admitted }));
    `;

    const runs = Array.from({ length: 8 }, (_, i) =>
      new Promise((resolvePromise, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", workerCode, statePath, `worker-${i}`], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err += d));
        child.on("close", (code) => {
          if (code !== 0) reject(new Error(`Worker ${i} failed (${code}): ${err}`));
          else resolvePromise(JSON.parse(out));
        });
      })
    );

    const outcomes = await Promise.all(runs);
    const admittedCount = outcomes.filter((o) => o.admitted).length;
    // Triangle/2-option on A(1), B(1), C(1) with {A,B}|{B,C} allows AT MOST 2 concurrent users (since 3 picking {A,B} > 2)!
    assert.equal(admittedCount, 2, `Expected exactly 2 safe admissions under contention, got ${admittedCount}`);

    const finalAnalysis = broker.analyzeSafety();
    assert.equal(finalAnalysis.safe, true);
    assert.equal(finalAnalysis.activeLeases.length, 2);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("matchGlob supports *, **, ?, Windows case option, and resists ReDoS", () => {
  assert.equal(matchGlob("src/auth/**", "src/auth/jwt.ts", { ignoreCase: false }), true);
  assert.equal(matchGlob("src/auth/**", "src/auth/v2/oauth/token.ts", { ignoreCase: false }), true);
  assert.equal(matchGlob("src/auth/**", "src/billing/stripe.ts", { ignoreCase: false }), false);
  assert.equal(matchGlob("src/**/test_*.mjs", "src/core/sub/test_1.mjs", { ignoreCase: false }), true);
  assert.equal(matchGlob("src/a?c.js", "src/abc.js", { ignoreCase: false }), true);
  assert.equal(matchGlob("src/a?c.js", "src/abbc.js", { ignoreCase: false }), false);
  assert.equal(matchGlob("SRC/Auth/*.TS", "src/auth/jwt.ts", { ignoreCase: true }), true);
  assert.equal(matchGlob("SRC/Auth/*.TS", "src/auth/jwt.ts", { ignoreCase: false }), false);

  // Pathological multi-star pattern (would cause catastrophic regex backtracking in naive regex matchers)
  const t0 = performance.now();
  const pat = "*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b";
  const txt = "a".repeat(60);
  assert.equal(matchGlob(pat, txt, { ignoreCase: false }), false);
  assert.ok(performance.now() - t0 < 50);
});

test("weighted Min-Cost settlement minimizes cost across resource defaults and per-agent edge overrides", () => {
  const broker = new ChorusLeaseBroker({ store: new MemoryStore() });
  broker.registerResources([
    { id: "gpu:h100", capacity: 1, cost: 10 },
    { id: "gpu:a100", capacity: 1, cost: 3 },
    { id: "gpu:l4", capacity: 1, cost: 1 },
  ]);

  broker.reserveLease("cheap-job", [
    { name: "any", resources: ["gpu:h100", "gpu:a100", "gpu:l4"] },
  ]);
  broker.reserveLease("premium-job", [
    {
      name: "any",
      resources: ["gpu:h100", "gpu:a100"],
      costs: { "gpu:h100": -5, "gpu:a100": 4 }, // strongly prefers H100
    },
  ]);

  const preview = broker.settle({ preview: true, optimizeCost: true });
  assert.equal(preview.assignments["premium-job"], "gpu:h100");
  assert.equal(preview.assignments["cheap-job"], "gpu:l4");
  assert.equal(preview.totalCost, -4); // -5 + 1

  const settled = broker.settle({ preview: false, optimizeCost: true });
  assert.equal(settled.settled, true);
  assert.equal(settled.totalCost, -4);
  assert.equal(settled.assignments["premium-job"], "gpu:h100");
  assert.equal(settled.assignments["cheap-job"], "gpu:l4");
});

test("delegateLease enforces monotone attenuation, TTL cap, parent deactivation, and token auth", () => {
  let fakeNow = 1_700_000_000_000;
  const broker = new ChorusLeaseBroker({
    store: new MemoryStore(),
    clock: () => fakeNow,
    requireTokens: true,
  });
  broker.registerResources(["A", "B", "C"]);

  const parent = broker.reserveLease("lead-agent", [
    { name: "optA", resources: ["A"] },
    { name: "optB", resources: ["B"] },
  ], { ttlMs: 60_000 });
  assert.equal(parent.admitted, true);

  // Widening to non-parent option rejected
  assert.throws(
    () => broker.delegateLease({
      parentLeaseId: parent.leaseId,
      parentLeaseToken: parent.leaseToken,
      childAgentId: "sub-agent",
      optionNames: ["optA", "optC"],
    }),
    /Cannot widen delegation/
  );

  // Exceeding parent remaining TTL rejected
  fakeNow += 20_000;
  assert.throws(
    () => broker.delegateLease({
      parentLeaseId: parent.leaseId,
      parentLeaseToken: parent.leaseToken,
      childAgentId: "sub-agent",
      optionNames: ["optA"],
      ttlMs: 50_000,
    }),
    /cannot exceed parent lease remaining TTL/
  );

  // Valid attenuated delegation (strict subset optA, 30s <= 40s remaining)
  const child = broker.delegateLease({
    parentLeaseId: parent.leaseId,
    parentLeaseToken: parent.leaseToken,
    childAgentId: "sub-agent",
    optionNames: ["optA"],
    ttlMs: 30_000,
  });
  assert.equal(child.delegated, true);
  assert.equal(child.delegatedFrom, parent.leaseId);
  assert.equal(child.agentId, "sub-agent");
  assert.equal(child.expiresAt, fakeNow + 30_000);
  const verifiedChild = broker.verifyToken(child.leaseToken);
  assert.equal(verifiedChild.valid, true);
  assert.equal(verifiedChild.payload.delegatedFrom, parent.leaseId);

  // Parent is DELEGATED -> cannot commit, renew, return, revoke, or access tools!
  assert.throws(
    () => broker.commitChoice({ leaseId: parent.leaseId, optionName: "optB", leaseToken: parent.leaseToken }),
    /status DELEGATED/
  );
  assert.throws(
    () => broker.revokeLease({ leaseId: parent.leaseId }),
    /Cannot revoke delegated lease/
  );
  const parentHook = broker.authorizeToolAccess({ agentId: "lead-agent", resourceId: "A", leaseToken: parent.leaseToken });
  assert.equal(parentHook.allowed, false);
  assert.equal(parentHook.code, "NO_ACTIVE_LEASE");

  // Child CAN authorize and bind to A with its attenuated token!
  const childHook = broker.authorizeToolAccess({ agentId: "sub-agent", resourceId: "A", leaseToken: child.leaseToken });
  assert.equal(childHook.allowed, true);
  assert.equal(childHook.boundResource, "A");

  // Because parent attenuated {optA, optB} -> {optA}, B is now free for another agent!
  const other = broker.reserveLease("peer-agent", [{ name: "onlyB", resources: ["B"] }]);
  assert.equal(other.admitted, true);
});

test("sensitivityMap accounts for BOUND leases consistently with simulateResourceLoss", () => {
  const broker = new ChorusLeaseBroker({ store: new MemoryStore() });
  broker.registerResources([
    { id: "R1", capacity: 1 },
    { id: "R2", capacity: 2 },
  ]);
  broker.reserveLease("a1", [{ name: "o1", resources: ["R1"] }]);
  broker.authorizeToolAccess({ agentId: "a1", resourceId: "R1" }); // BOUND to R1 (1/1)

  const smap = broker.sensitivityMap({ delta: 1 });
  const r1 = smap.resources.find((r) => r.id === "R1");
  const r2 = smap.resources.find((r) => r.id === "R2");
  assert.equal(r1.boundCount, 1);
  assert.equal(r1.availableCapacity, 0);
  assert.equal(r1.isSpof, true);
  assert.equal(r1.safeAfterLoss, false);
  assert.equal(r1.slackAfterLoss, -1);

  assert.equal(r2.boundCount, 0);
  assert.equal(r2.isSpof, false);
  assert.equal(r2.safeAfterLoss, true);
  assert.equal(r2.maxTolerableLoss, 2);
});

test("Astra P1 regression fixtures: combined bound+unbound loss deficit, CHOSEN delegation, temporal ceiling, and out-of-workspace glob rejection", () => {
  // Astra P1-1: totalCapacity=3, bound=2, available=1, unbound singleton=1, delta=2 => final cap=1, demand=3 => slack=-2!
  let fakeNow = 1_700_000_000_000;
  const broker = new ChorusLeaseBroker({ store: new MemoryStore(), clock: () => fakeNow });
  broker.registerResources([{ id: "R", capacity: 3 }]);
  broker.reserveLease("b1", [{ name: "o", resources: ["R"] }]);
  broker.reserveLease("b2", [{ name: "o", resources: ["R"] }]);
  broker.reserveLease("u1", [{ name: "o", resources: ["R"] }]);
  assert.equal(broker.authorizeToolAccess({ agentId: "b1", resourceId: "R" }).allowed, true);
  assert.equal(broker.authorizeToolAccess({ agentId: "b2", resourceId: "R" }).allowed, true);

  const sens2 = broker.sensitivityMap({ delta: 2 });
  const rItem = sens2.resources.find((x) => x.id === "R");
  assert.equal(rItem.safeAfterLoss, false);
  assert.equal(rItem.slackAfterLoss, -2);
  assert.equal(rItem.boundShortfall, 1);

  const sim2 = broker.simulateResourceLoss("R", 2);
  assert.equal(sim2.safe, false);
  assert.equal(sim2.slack, -2);
  assert.equal(sim2.boundShortfall, 1);

  // Astra P1-2 & P1-3: CHOSEN parent delegation preserves status=CHOSEN AND enforces temporal ceiling across renewLease!
  const b2 = new ChorusLeaseBroker({ store: new MemoryStore(), clock: () => fakeNow, requireTokens: true });
  b2.registerResources(["X", "Y"]);
  const parent = b2.reserveLease("lead", [
    { name: "optX", resources: ["X"] },
    { name: "optY", resources: ["Y"] },
  ], { ttlMs: 60_000 });
  b2.commitChoice({ leaseId: parent.leaseId, optionName: "optX", leaseToken: parent.leaseToken });

  fakeNow += 10_000;
  const child = b2.delegateLease({
    parentLeaseId: parent.leaseId,
    parentLeaseToken: parent.leaseToken,
    childAgentId: "worker",
    optionNames: ["optX"],
    ttlMs: 20_000,
  });
  assert.equal(child.status, "CHOSEN");
  assert.equal(child.chosenOption, "optX");

  // Child CAN renew up to parent's original ceiling (fakeNow + 50_000)...
  const renOk = b2.renewLease({ leaseId: child.leaseId, leaseToken: child.leaseToken, ttlMs: 40_000 });
  assert.equal(renOk.expiresAt, fakeNow + 40_000);
  // ...but CANNOT renew past parent's original ceiling (fakeNow + 50_001)!
  assert.throws(
    () => b2.renewLease({ leaseId: child.leaseId, leaseToken: renOk.leaseToken, ttlMs: 55_000 }),
    /inherited expiry ceiling/
  );

  // Glob security: workspace-relative "**" MUST NOT match out-of-workspace absolute paths or ".." traversals!
  assert.equal(matchGlob("**", "/etc/passwd", { ignoreCase: false }), false);
  assert.equal(matchGlob("**", "C:/Windows/System32/cmd.exe", { ignoreCase: true }), false);
  assert.equal(matchGlob("src/**", "src/../secret.env", { ignoreCase: false }), false);
});
