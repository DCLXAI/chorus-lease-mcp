import test from "node:test";
import assert from "node:assert/strict";
import { checkSafety, solveMaxDeficit, minimizeCore } from "../src/core/solver.mjs";

function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bruteForceMaxDeficit(resources, grants) {
  const m = resources.length;
  const idxMap = new Map(resources.map((r, i) => [r.id, i]));
  const userMasks = grants.map((g) =>
    g.options.map((o) => {
      let mask = 0;
      for (const rid of o.resources) mask |= 1 << idxMap.get(rid);
      return mask;
    })
  );
  let best = -Infinity;
  for (let w = 1; w < (1 << m); w++) {
    let cap = 0;
    for (let r = 0; r < m; r++) if (w & (1 << r)) cap += resources[r].capacity;
    let dem = 0;
    for (const opts of userMasks) {
      if (opts.some((om) => (om & ~w) === 0)) dem++;
    }
    if (dem - cap > best) best = dem - cap;
  }
  return { safe: best <= 0, maxDeficit: best, slack: best === 0 ? 0 : -best };
}

test("exact solver matches 2^m brute-force oracle on 2,500 random instances", () => {
  const rng = makeRng(20261214);
  for (let i = 0; i < 2500; i++) {
    const m = 1 + Math.floor(rng() * 6);
    const n = Math.floor(rng() * 7);
    const resources = Array.from({ length: m }, (_, r) => ({
      id: `R${r}`,
      capacity: rng() < 0.08 ? 0 : 1 + Math.floor(rng() * 2),
    }));
    const grants = Array.from({ length: n }, (_, u) => ({
      userId: `U${u}`,
      options: Array.from({ length: 1 + Math.floor(rng() * 3) }, (_, o) => {
        const sz = 1 + Math.floor(rng() * Math.min(m, 3));
        const s = new Set();
        while (s.size < sz) s.add(`R${Math.floor(rng() * m)}`);
        return { name: `O${o}`, resources: Array.from(s) };
      }),
    }));
    const exp = bruteForceMaxDeficit(resources, grants);
    const dec = checkSafety(resources, grants);
    const opt = solveMaxDeficit(resources, grants);
    assert.equal(dec.safe, exp.safe, `decision mismatch #${i}`);
    assert.equal(opt.safe, exp.safe, `opt safe mismatch #${i}`);
    assert.equal(opt.maxDeficit, exp.maxDeficit, `maxDeficit mismatch #${i}`);
    assert.equal(opt.slack, exp.slack, `slack mismatch #${i}`);
  }
});

test("supports >64 resources (100 resources), special JS IDs, and S9 250-resource chain", () => {
  const specialRes = [
    { id: "__proto__", capacity: 1 },
    { id: "constructor", capacity: 1 },
    { id: "toString", capacity: 1 },
  ];
  assert.equal(
    checkSafety(specialRes, [
      { userId: "__proto__", options: [{ name: "constructor", resources: ["__proto__"] }, { name: "b", resources: ["constructor"] }] },
      { userId: "toString", options: [{ name: "any", resources: ["__proto__", "constructor"] }] },
    ]).safe,
    true
  );

  // S9 (250 resources cap=2, 200 users x 3 options => 3^200 ~ 2.66e95 combinations!)
  const s9Res = Array.from({ length: 250 }, (_, i) => ({ id: `R${i}`, capacity: 2 }));
  const s9Grants = Array.from({ length: 200 }, (_, u) => ({
    userId: `U${u}`,
    options: [
      { name: "a", resources: [`R${u}`, `R${u + 1}`] },
      { name: "b", resources: [`R${u + 2}`, `R${u + 3}`] },
      { name: "c", resources: [`R${u + 4}`, `R${u + 5}`] },
    ],
  }));
  const analysis = solveMaxDeficit(s9Res, s9Grants);
  assert.equal(analysis.safe, true);
  assert.equal(analysis.slack, 0);

  // Reducing R100 from 2 to 1 triggers violation with slack = -1
  const s9Loss = s9Res.map((r) => (r.id === "R100" ? { id: r.id, capacity: 1 } : r));
  const lossRes = solveMaxDeficit(s9Loss, s9Grants);
  assert.equal(lossRes.safe, false);
  assert.equal(lossRes.slack, -1);
});

test("minimizeCore returns true user inclusion-minimal core", () => {
  const resources = [{ id: "A", capacity: 1 }, { id: "B", capacity: 3 }];
  const grants = [
    { userId: "a1", options: [{ name: "o", resources: ["A"] }] },
    { userId: "a2", options: [{ name: "o", resources: ["A"] }] },
    { userId: "b1", options: [{ name: "o", resources: ["B"] }] },
    { userId: "b2", options: [{ name: "o", resources: ["B"] }] },
    { userId: "b3", options: [{ name: "o", resources: ["B"] }] },
    { userId: "b4", options: [{ name: "o", resources: ["B"] }] },
  ];
  const core = minimizeCore(resources, grants);
  const coreGrants = grants.filter((g) => core.userIds.includes(g.userId));
  assert.equal(checkSafety(resources, coreGrants).safe, false);
  for (const uid of core.userIds) {
    assert.equal(checkSafety(resources, coreGrants.filter((g) => g.userId !== uid)).safe, true);
  }
});
