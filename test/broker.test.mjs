import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";

import { ChorusLeaseBroker } from "../src/broker/lease-broker.mjs";
import { FileStore, MemoryStore } from "../src/store/file-store.mjs";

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
