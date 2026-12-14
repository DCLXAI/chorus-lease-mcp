import test from "node:test";
import assert from "node:assert/strict";
import {
  checkSafety,
  solveMaxDeficit,
  minimizeCore,
  solveMinCostMatching,
  computeSensitivityMap,
} from "../src/core/solver.mjs";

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

function bruteForceMinCostMatching(resources, choices) {
  const cap = new Map(resources.map((r) => [r.id, r.capacity]));
  const baseCost = new Map(resources.map((r) => [r.id, r.cost ?? 0]));
  let bestMatched = -1;
  let bestCost = Infinity;

  function dfs(idx, matched, cost) {
    if (idx === choices.length) {
      if (matched > bestMatched || (matched === bestMatched && cost < bestCost)) {
        bestMatched = matched;
        bestCost = cost;
      }
      return;
    }
    const u = choices[idx];
    for (const rid of u.resources) {
      const rem = cap.get(rid) || 0;
      if (rem > 0) {
        cap.set(rid, rem - 1);
        const c = u.costs && Object.prototype.hasOwnProperty.call(u.costs, rid)
          ? u.costs[rid]
          : (baseCost.get(rid) ?? 0);
        dfs(idx + 1, matched + 1, cost + c);
        cap.set(rid, rem);
      }
    }
    // Also allow leaving u unmatched only if checking max-card
    dfs(idx + 1, matched, cost);
  }

  dfs(0, 0, 0);
  return { matched: bestMatched === choices.length, matchedCount: bestMatched, totalCost: bestCost === 0 ? 0 : bestCost };
}

test("solveMinCostMatching matches brute-force oracle across 1,000 random weighted (incl. negative cost) instances", () => {
  const rng = makeRng(20260201);
  for (let i = 0; i < 1000; i++) {
    const m = 1 + Math.floor(rng() * 5);
    const n = Math.floor(rng() * 6);
    const resources = Array.from({ length: m }, (_, r) => ({
      id: `R${r}`,
      capacity: rng() < 0.15 ? 0 : 1 + Math.floor(rng() * 2),
      cost: Math.floor(rng() * 21) - 10,
    }));
    const choices = Array.from({ length: n }, (_, u) => {
      const sz = 1 + Math.floor(rng() * m);
      const s = new Set();
      while (s.size < sz) s.add(`R${Math.floor(rng() * m)}`);
      const arr = Array.from(s);
      const costs = {};
      for (const rid of arr) {
        if (rng() < 0.5) costs[rid] = Math.floor(rng() * 21) - 10;
      }
      return { userId: `U${u}`, resources: arr, costs };
    });

    const exp = bruteForceMinCostMatching(resources, choices);
    const got = solveMinCostMatching(resources, choices);
    assert.equal(got.matched, exp.matched, `matched mismatch #${i}`);
    if (exp.matched) {
      assert.equal(got.assignments.size, choices.length, `assignments size mismatch #${i}`);
      assert.equal(got.totalCost, exp.totalCost, `totalCost mismatch #${i}`);
    } else {
      assert.equal(got.totalCost, null);
      assert.equal(got.assignments, null);
    }
  }
});

test("computeSensitivityMap matches exact brute-force loss oracle across 600 random instances + S9 250-res SPOF scan", () => {
  const rng = makeRng(20260202);
  for (let i = 0; i < 600; i++) {
    const m = 1 + Math.floor(rng() * 6);
    const n = Math.floor(rng() * 7);
    const delta = 1 + Math.floor(rng() * 2);
    const resources = Array.from({ length: m }, (_, r) => ({
      id: `R${r}`,
      capacity: rng() < 0.12 ? 0 : 1 + Math.floor(rng() * 3),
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

    const smap = computeSensitivityMap(resources, grants, { delta });
    const base = bruteForceMaxDeficit(resources, grants);
    assert.equal(smap.safe, base.safe, `base safe mismatch #${i}`);
    assert.equal(smap.slack, base.slack, `base slack mismatch #${i}`);

    for (const item of smap.resources) {
      const orig = resources.find((r) => r.id === item.id);
      const effDelta = Math.min(delta, orig.capacity);
      const reduced = resources.map((r) => (r.id === item.id ? { id: r.id, capacity: r.capacity - effDelta } : r));
      const expLoss = bruteForceMaxDeficit(reduced, grants);
      assert.equal(item.safeAfterLoss, expLoss.safe, `safeAfterLoss mismatch #${i} ${item.id}`);
      assert.equal(item.slackAfterLoss, expLoss.slack, `slackAfterLoss mismatch #${i} ${item.id}`);

      if (orig.capacity > 0) {
        const red1 = resources.map((r) => (r.id === item.id ? { id: r.id, capacity: r.capacity - 1 } : r));
        const expSpof = base.safe && !bruteForceMaxDeficit(red1, grants).safe;
        assert.equal(item.isSpof, expSpof, `isSpof mismatch #${i} ${item.id}`);
      } else {
        assert.equal(item.isSpof, false);
      }
    }
  }

  // S9 250-resource chain: R4..R200 (197 resources) are exact SPOFs!
  const s9Res = Array.from({ length: 250 }, (_, i) => ({ id: `R${i}`, capacity: 2 }));
  const s9Grants = Array.from({ length: 200 }, (_, u) => ({
    userId: `U${u}`,
    options: [
      { name: "a", resources: [`R${u}`, `R${u + 1}`] },
      { name: "b", resources: [`R${u + 2}`, `R${u + 3}`] },
      { name: "c", resources: [`R${u + 4}`, `R${u + 5}`] },
    ],
  }));
  const t0 = performance.now();
  const s9Map = computeSensitivityMap(s9Res, s9Grants, { delta: 1 });
  const elapsedMs = performance.now() - t0;
  assert.equal(s9Map.safe, true);
  assert.equal(s9Map.slack, 0);
  assert.equal(s9Map.criticalSpofs.length, 197);
  assert.equal(s9Map.criticalSpofs[0], "R4");
  assert.equal(s9Map.criticalSpofs[s9Map.criticalSpofs.length - 1], "R200");
  assert.ok(elapsedMs < 250, `Expected Forward-Backward DP on S9 to finish well under 250ms, took ${elapsedMs.toFixed(2)}ms`);
});

test("Astra P0 regression fixtures: b=0 singleton sensitivity + bounded numeric cost contract", () => {
  // Astra P0-1: b=0 singleton resource with 1 user -> D_R^+ = 0, loss of 1 -> unsafe, slack = -1
  const single = computeSensitivityMap(
    [{ id: "R", capacity: 1 }],
    [{ userId: "U", options: [{ name: "only", resources: ["R"] }] }],
    { delta: 1 }
  );
  assert.equal(single.safe, true);
  assert.equal(single.slack, 0);
  assert.equal(single.resources[0].maxDeficitWhenIncluded, 0);
  assert.equal(single.resources[0].safeAfterLoss, false);
  assert.equal(single.resources[0].slackAfterLoss, -1);
  assert.equal(single.resources[0].isSpof, true);

  // Astra P0-2: Extreme +/- Number.MAX_VALUE costs that would overflow Johnson reduced costs MUST be rejected!
  assert.throws(
    () => solveMinCostMatching(
      [{ id: "R", capacity: 2 }],
      [
        { userId: "A", resources: ["R"], costs: { R: -Number.MAX_VALUE } },
        { userId: "B", resources: ["R"], costs: { R: Number.MAX_VALUE } },
      ]
    ),
    /\|cost\| <=/
  );

  // Disconnected unused resource with positive-cost active resource preserves non-negative Johnson potentials
  const disc = solveMinCostMatching(
    [
      { id: "R_used", capacity: 1, cost: 5 },
      { id: "R_unused", capacity: 1, cost: 0 },
    ],
    [{ userId: "A", resources: ["R_used"] }]
  );
  assert.equal(disc.matched, true);
  assert.equal(disc.totalCost, 5);
  assert.equal(disc.assignments.get("A"), "R_used");
});
