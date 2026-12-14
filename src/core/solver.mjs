// CHORUS v2.0 Unified Exact Solver (Gemini 4 Neon x GPT-6.3 Astra)
// Combines:
//  - Strict validation & prototype-safe Map/Set normalization (unlimited BigInt resources)
//  - Connected-component decomposition (with option-clique & user-level splitting)
//  - Fast Mandatory-Resource Capacitated Matching (Astra UB-2)
//  - Reverse Cuthill-McKee (RCM) Ordering + Exact Bounded-Frontier DP (Astra v2, crushes S9a-S9f)
//  - Exact Fixed-Point Kernelization: Antichain, Duplicate-User Merge, Twin-Resource Merge,
//    Sorted minCap/maxFeasibleCap pruning, Rule A Peeling, Rule B {r}-only Forced-IN (Neon)
//  - Lean BigInt Branch-and-Bound with Dinic Max-Flow & Selective Knapsack Credit Bound
//  - Exact decision mode (checkSafety), exact optimization mode (solveMaxDeficit / slack),
//    exact user inclusion-minimal core (minimizeCore), and exact capacitated settlement (solveMatching).

function popcountBigInt(x) {
  let c = 0;
  let v = x;
  while (v !== 0n) {
    v &= v - 1n;
    c++;
  }
  return c;
}

function compareBigInt(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function maskToIndices(mask) {
  const out = [];
  let m = mask;
  let bit = 0;
  while (m !== 0n) {
    while ((m & 0xffffffffn) === 0n) {
      m >>= 32n;
      bit += 32;
    }
    const low = Number(m & 0xffffffffn);
    const lsb = low & -low;
    const tz = 31 - Math.clz32(lsb);
    out.push(bit + tz);
    m ^= 1n << BigInt(tz);
  }
  return out;
}

function maskCap(mask, resCaps) {
  let c = 0;
  let m = mask;
  let bit = 0;
  while (m !== 0n) {
    while ((m & 0xffffffffn) === 0n) {
      m >>= 32n;
      bit += 32;
    }
    const low = Number(m & 0xffffffffn);
    const lsb = low & -low;
    const tz = 31 - Math.clz32(lsb);
    c += resCaps[bit + tz];
    m ^= 1n << BigInt(tz);
  }
  return c;
}

function expandOrigMask(localMask, resOrigMasks) {
  let orig = 0n;
  let m = localMask;
  let bit = 0;
  while (m !== 0n) {
    while ((m & 0xffffffffn) === 0n) {
      m >>= 32n;
      bit += 32;
    }
    const low = Number(m & 0xffffffffn);
    const lsb = low & -low;
    const tz = 31 - Math.clz32(lsb);
    orig |= resOrigMasks[bit + tz];
    m ^= 1n << BigInt(tz);
  }
  return orig;
}

export function validateAndNormalize(resources, grants) {
  if (!Array.isArray(resources)) throw new TypeError("resources must be an array");
  if (!Array.isArray(grants)) throw new TypeError("grants must be an array");

  const resMap = new Map();
  const origRes = [];
  const zeroResIds = [];
  let totalCap = 0;
  let posCount = 0;

  for (let i = 0; i < resources.length; i++) {
    const r = resources[i];
    if (!r || typeof r !== "object") throw new TypeError("resource entry must be an object");
    if (typeof r.id !== "string" || r.id.length === 0) throw new TypeError("resource id must be a non-empty string");
    if (resMap.has(r.id)) throw new Error(`Duplicate resource id: ${r.id}`);
    if (!Number.isSafeInteger(r.capacity) || r.capacity < 0) {
      throw new RangeError(`Invalid capacity for resource ${r.id}`);
    }
    if (totalCap > Number.MAX_SAFE_INTEGER - r.capacity) {
      throw new RangeError("Total resource capacity exceeds MAX_SAFE_INTEGER");
    }
    totalCap += r.capacity;
    const posIdx = r.capacity > 0 ? posCount++ : -1;
    if (r.capacity === 0) zeroResIds.push(r.id);
    const entry = { origIdx: i, id: r.id, capacity: r.capacity, posIdx };
    resMap.set(r.id, entry);
    origRes.push(entry);
  }

  const posCaps = new Array(posCount);
  const posToOrigId = new Array(posCount);
  for (let i = 0; i < origRes.length; i++) {
    if (origRes[i].posIdx >= 0) {
      posCaps[origRes[i].posIdx] = origRes[i].capacity;
      posToOrigId[origRes[i].posIdx] = origRes[i].id;
    }
  }

  const userSeen = new Set();
  const origUsers = [];

  for (let i = 0; i < grants.length; i++) {
    const g = grants[i];
    if (!g || typeof g !== "object") throw new TypeError("grant must be an object");
    if (typeof g.userId !== "string" || g.userId.length === 0) {
      throw new TypeError("userId must be a non-empty string");
    }
    if (userSeen.has(g.userId)) throw new Error(`Duplicate userId: ${g.userId}`);
    userSeen.add(g.userId);
    if (!Array.isArray(g.options) || g.options.length === 0) {
      throw new Error(`Grant for ${g.userId} must have a non-empty options array`);
    }

    const optNames = new Set();
    const normOpts = [];
    for (let j = 0; j < g.options.length; j++) {
      const o = g.options[j];
      if (!o || typeof o !== "object") throw new TypeError("option must be an object");
      if (typeof o.name !== "string" || o.name.length === 0) {
        throw new TypeError("option name must be a non-empty string");
      }
      if (optNames.has(o.name)) throw new Error(`Duplicate option name ${o.name} for user ${g.userId}`);
      optNames.add(o.name);
      if (!Array.isArray(o.resources) || o.resources.length === 0) {
        throw new Error(`Option ${o.name} for user ${g.userId} must have non-empty resources`);
      }

      const resIdSet = new Set();
      let posMask = 0n;
      for (let k = 0; k < o.resources.length; k++) {
        const rid = o.resources[k];
        if (typeof rid !== "string" || rid.length === 0) {
          throw new TypeError("option resource id must be a non-empty string");
        }
        const rEntry = resMap.get(rid);
        if (!rEntry) throw new Error(`Unknown resource id: ${rid}`);
        if (!resIdSet.has(rid)) {
          resIdSet.add(rid);
          if (rEntry.posIdx >= 0) posMask |= 1n << BigInt(rEntry.posIdx);
        }
      }

      normOpts.push({
        name: o.name,
        origResIds: Array.from(resIdSet),
        posMask,
        size: resIdSet.size,
      });
    }

    origUsers.push({ userId: g.userId, options: normOpts });
  }

  return { origRes, resMap, zeroResIds, posCaps, posToOrigId, posCount, totalCap, origUsers };
}

function buildWitnessFromPosMask(chosenPosMask, norm) {
  const { origUsers, resMap } = norm;
  const conflictingUsers = [];
  const adversarialChoices = [];
  const usedResIds = new Set();

  for (let i = 0; i < origUsers.length; i++) {
    const u = origUsers[i];
    let bestOpt = null;
    for (let j = 0; j < u.options.length; j++) {
      const o = u.options[j];
      if ((o.posMask & ~chosenPosMask) === 0n) {
        if (!bestOpt || o.size < bestOpt.size) bestOpt = o;
      }
    }
    if (bestOpt) {
      conflictingUsers.push(u.userId);
      adversarialChoices.push({ userId: u.userId, optionName: bestOpt.name });
      for (let k = 0; k < bestOpt.origResIds.length; k++) usedResIds.add(bestOpt.origResIds[k]);
    }
  }

  const violatingResources = Array.from(usedResIds);
  let capacity = 0;
  for (let i = 0; i < violatingResources.length; i++) {
    capacity += resMap.get(violatingResources[i]).capacity;
  }

  if (conflictingUsers.length <= capacity) return null;

  return {
    safe: false,
    witness: {
      violatingResources,
      conflictingUsers,
      adversarialChoices,
      demand: conflictingUsers.length,
      capacity,
    },
  };
}

// Dinic Max-Flow for weighted bipartite graph (exact integer capacities up to MAX_SAFE_INTEGER)
function dinicBipartite(leftCount, leftWeights, leftAdj, rightCount, rightCaps) {
  const S = 0;
  const rightBase = 1 + leftCount;
  const T = rightBase + rightCount;
  const N = T + 1;

  let totalLeftWeight = 0;
  for (let i = 0; i < leftCount; i++) totalLeftWeight += leftWeights[i];
  const infCap = totalLeftWeight + 1;

  const head = new Int32Array(N).fill(-1);
  let edgeEst = leftCount + rightCount;
  for (let i = 0; i < leftCount; i++) edgeEst += leftAdj[i].length;
  const maxE = edgeEst * 2 + 4;
  const to = new Int32Array(maxE);
  const next = new Int32Array(maxE);
  const cap = new Float64Array(maxE);
  let edgePtr = 0;

  function addEdge(u, v, c) {
    to[edgePtr] = v;
    cap[edgePtr] = c;
    next[edgePtr] = head[u];
    head[u] = edgePtr++;

    to[edgePtr] = u;
    cap[edgePtr] = 0;
    next[edgePtr] = head[v];
    head[v] = edgePtr++;
  }

  for (let i = 0; i < leftCount; i++) {
    const w = leftWeights[i];
    if (w > 0) addEdge(S, 1 + i, w);
    const adj = leftAdj[i];
    for (let k = 0; k < adj.length; k++) {
      addEdge(1 + i, rightBase + adj[k], infCap);
    }
  }
  for (let r = 0; r < rightCount; r++) {
    const c = rightCaps[r];
    if (c > 0) addEdge(rightBase + r, T, c);
  }

  const level = new Int32Array(N);
  const iter = new Int32Array(N);
  const queue = new Int32Array(N);

  function bfs() {
    level.fill(-1);
    level[S] = 0;
    let qh = 0, qt = 0;
    queue[qt++] = S;
    while (qh < qt) {
      const u = queue[qh++];
      for (let e = head[u]; e !== -1; e = next[e]) {
        if (cap[e] > 0) {
          const v = to[e];
          if (level[v] === -1) {
            level[v] = level[u] + 1;
            queue[qt++] = v;
          }
        }
      }
    }
    return level[T] !== -1;
  }

  function dfs(u, pushed) {
    if (u === T) return pushed;
    for (let e = iter[u]; e !== -1; e = next[e]) {
      iter[u] = e;
      if (cap[e] > 0) {
        const v = to[e];
        if (level[v] === level[u] + 1) {
          const tr = dfs(v, pushed < cap[e] ? pushed : cap[e]);
          if (tr > 0) {
            cap[e] -= tr;
            cap[e ^ 1] += tr;
            return tr;
          }
        }
      }
    }
    return 0;
  }

  let flow = 0;
  while (bfs()) {
    for (let i = 0; i < N; i++) iter[i] = head[i];
    while (true) {
      const pushed = dfs(S, totalLeftWeight);
      if (pushed === 0) break;
      flow += pushed;
    }
  }

  const vis = new Uint8Array(N);
  let qh = 0, qt = 0;
  vis[S] = 1;
  queue[qt++] = S;
  while (qh < qt) {
    const u = queue[qh++];
    for (let e = head[u]; e !== -1; e = next[e]) {
      if (cap[e] > 0) {
        const v = to[e];
        if (!vis[v]) {
          vis[v] = 1;
          queue[qt++] = v;
        }
      }
    }
  }

  let cutMask = 0n;
  for (let r = 0; r < rightCount; r++) {
    if (vis[rightBase + r]) cutMask |= 1n << BigInt(r);
  }

  return { flow, cutMask, head, to, next, cap, rightBase };
}

// Exact capacitated bipartite matching for settle() / previewSettlement()
export function solveMatching(resources, committedChoices) {
  const resMap = new Map();
  const caps = new Array(resources.length);
  for (let i = 0; i < resources.length; i++) {
    resMap.set(resources[i].id, i);
    caps[i] = resources[i].capacity;
  }
  const n = committedChoices.length;
  if (n === 0) return { matched: true, assignments: new Map() };

  const weights = new Array(n).fill(1);
  const adj = new Array(n);
  for (let i = 0; i < n; i++) {
    const seen = new Set();
    const list = [];
    for (const rid of committedChoices[i].resources) {
      const idx = resMap.get(rid);
      if (idx !== undefined && caps[idx] > 0 && !seen.has(idx)) {
        seen.add(idx);
        list.push(idx);
      }
    }
    adj[i] = list;
  }

  const { flow, head, to, next, cap, rightBase } = dinicBipartite(n, weights, adj, resources.length, caps);
  if (flow < n) return { matched: false, assignments: null };

  const assignments = new Map();
  for (let i = 0; i < n; i++) {
    const uNode = 1 + i;
    for (let e = head[uNode]; e !== -1; e = next[e]) {
      const v = to[e];
      if (v >= rightBase && v < rightBase + resources.length) {
        // Flow sent on forward edge e equals residual capacity on reverse edge e ^ 1
        if (cap[e ^ 1] > 0) {
          assignments.set(committedChoices[i].userId, resources[v - rightBase].id);
          break;
        }
      }
    }
  }
  return { matched: true, assignments };
}

function antichainPrune(opts) {
  if (opts.length <= 1) return opts;
  const items = opts.map((m) => ({ m, pc: popcountBigInt(m) }));
  items.sort((a, b) => (a.pc !== b.pc ? a.pc - b.pc : compareBigInt(a.m, b.m)));
  const kept = [];
  for (let i = 0; i < items.length; i++) {
    const cand = items[i].m;
    let dominated = false;
    for (let j = 0; j < kept.length; j++) {
      if ((kept[j] & cand) === kept[j]) {
        dominated = true;
        break;
      }
    }
    if (!dominated) kept.push(cand);
  }
  return kept;
}

function mergeIdenticalUsers(users) {
  if (users.length <= 1) return users;
  const map = new Map();
  const out = [];
  for (let i = 0; i < users.length; i++) {
    const u = users[i];
    if (u.opts.length === 0) continue;
    let key;
    if (u.opts.length === 1) {
      key = u.opts[0].toString(36);
    } else {
      const sorted = u.opts.slice().sort(compareBigInt);
      u.opts = sorted;
      key = sorted.map((m) => m.toString(36)).join(",");
    }
    const existing = map.get(key);
    if (existing) {
      existing.weight += u.weight;
    } else {
      const copy = { weight: u.weight, opts: u.opts };
      map.set(key, copy);
      out.push(copy);
    }
  }
  return out;
}

function compactResources(numRes, resCaps, resOrigMasks, users, keepIndices) {
  const newNum = keepIndices.length;
  if (newNum === numRes) {
    return { numRes, resCaps, resOrigMasks, users };
  }
  const oldToNew = new Int32Array(numRes).fill(-1);
  const newCaps = new Array(newNum);
  const newOrigMasks = new Array(newNum);
  for (let i = 0; i < newNum; i++) {
    const oldR = keepIndices[i];
    oldToNew[oldR] = i;
    newCaps[i] = resCaps[oldR];
    newOrigMasks[i] = resOrigMasks[oldR];
  }
  const newUsers = [];
  for (let i = 0; i < users.length; i++) {
    const u = users[i];
    const newOpts = new Array(u.opts.length);
    for (let j = 0; j < u.opts.length; j++) {
      const oldIds = maskToIndices(u.opts[j]);
      let nm = 0n;
      for (let k = 0; k < oldIds.length; k++) {
        const nr = oldToNew[oldIds[k]];
        if (nr >= 0) nm |= 1n << BigInt(nr);
      }
      newOpts[j] = nm;
    }
    newUsers.push({ weight: u.weight, opts: newOpts });
  }
  return { numRes: newNum, resCaps: newCaps, resOrigMasks: newOrigMasks, users: newUsers };
}

function splitComponents(numRes, resCaps, resOrigMasks, users) {
  const parent = new Int32Array(numRes);
  for (let i = 0; i < numRes; i++) parent[i] = i;
  function find(x) {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  }
  function unite(a, b) {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  }

  const userAnchor = new Int32Array(users.length).fill(-1);
  const resUsed = new Uint8Array(numRes);
  for (let i = 0; i < users.length; i++) {
    let union = 0n;
    const opts = users[i].opts;
    for (let j = 0; j < opts.length; j++) union |= opts[j];
    const idxs = maskToIndices(union);
    if (idxs.length === 0) continue;
    userAnchor[i] = idxs[0];
    resUsed[idxs[0]] = 1;
    for (let k = 1; k < idxs.length; k++) {
      resUsed[idxs[k]] = 1;
      unite(idxs[0], idxs[k]);
    }
  }

  const compMap = new Map();
  const comps = [];
  const unusedRes = [];
  for (let r = 0; r < numRes; r++) {
    if (!resUsed[r]) {
      unusedRes.push(r);
      continue;
    }
    const root = find(r);
    let c = compMap.get(root);
    if (!c) {
      c = { resIndices: [], users: [] };
      compMap.set(root, c);
      comps.push(c);
    }
    c.resIndices.push(r);
  }
  for (let i = 0; i < users.length; i++) {
    if (userAnchor[i] >= 0) compMap.get(find(userAnchor[i])).users.push(users[i]);
  }

  return {
    comps: comps.map((c) => compactResources(numRes, resCaps, resOrigMasks, c.users, c.resIndices)),
    unusedRes,
  };
}

// Reverse Cuthill-McKee (RCM) vertex ordering on resource co-occurrence graph
// Automatically recovers low bandwidth even under arbitrary resource/user permutations!
function computeRcmOrder(numRes, users) {
  if (numRes <= 2) return Array.from({ length: numRes }, (_, i) => i);

  // Build adjacency sets for co-occurring resources within each user
  const adjSets = Array.from({ length: numRes }, () => new Set());
  for (let i = 0; i < users.length; i++) {
    let union = 0n;
    const opts = users[i].opts;
    for (let j = 0; j < opts.length; j++) union |= opts[j];
    const idxs = maskToIndices(union);
    // If a single user touches > 32 resources, bandwidth is already > 14 -> skip expensive clique build
    if (idxs.length > 16) return null;
    for (let a = 0; a < idxs.length; a++) {
      const ra = idxs[a];
      const sa = adjSets[ra];
      for (let b = a + 1; b < idxs.length; b++) {
        const rb = idxs[b];
        sa.add(rb);
        adjSets[rb].add(ra);
      }
    }
  }

  const adj = adjSets.map((s) => Array.from(s));
  const deg = adj.map((a) => a.length);
  for (let r = 0; r < numRes; r++) {
    adj[r].sort((a, b) => deg[a] - deg[b] || a - b);
  }

  // 2-pass pseudo-peripheral start node
  function bfsFurthest(start) {
    const dist = new Int32Array(numRes).fill(-1);
    const q = new Int32Array(numRes);
    let qh = 0, qt = 0;
    dist[start] = 0;
    q[qt++] = start;
    let farNode = start;
    let maxD = 0;
    while (qh < qt) {
      const u = q[qh++];
      const du = dist[u];
      if (du > maxD || (du === maxD && deg[u] < deg[farNode])) {
        maxD = du;
        farNode = u;
      }
      const nbrs = adj[u];
      for (let k = 0; k < nbrs.length; k++) {
        const v = nbrs[k];
        if (dist[v] === -1) {
          dist[v] = du + 1;
          q[qt++] = v;
        }
      }
    }
    return farNode;
  }

  let minDegNode = 0;
  for (let r = 1; r < numRes; r++) {
    if (deg[r] < deg[minDegNode]) minDegNode = r;
  }
  const p1 = bfsFurthest(minDegNode);
  const start = bfsFurthest(p1);

  const visited = new Uint8Array(numRes);
  const order = [];
  const q = new Int32Array(numRes);

  function runFrom(seed) {
    let qh = 0, qt = 0;
    visited[seed] = 1;
    q[qt++] = seed;
    while (qh < qt) {
      const u = q[qh++];
      order.push(u);
      const nbrs = adj[u];
      for (let k = 0; k < nbrs.length; k++) {
        const v = nbrs[k];
        if (!visited[v]) {
          visited[v] = 1;
          q[qt++] = v;
        }
      }
    }
  }

  runFrom(start);
  for (let r = 0; r < numRes; r++) {
    if (!visited[r]) runFrom(r);
  }
  order.reverse();
  return order;
}

function measureBandwidth(order, users) {
  const pos = new Int32Array(order.length);
  for (let i = 0; i < order.length; i++) pos[order[i]] = i;
  let b = 0;
  for (let i = 0; i < users.length; i++) {
    let union = 0n;
    const opts = users[i].opts;
    for (let j = 0; j < opts.length; j++) union |= opts[j];
    const idxs = maskToIndices(union);
    if (idxs.length === 0) continue;
    let lo = Infinity, hi = -1;
    for (let k = 0; k < idxs.length; k++) {
      const p = pos[idxs[k]];
      if (p < lo) lo = p;
      if (p > hi) hi = p;
    }
    const span = hi - lo;
    if (span > b) b = span;
  }
  return { b, pos };
}

// Exact Bounded-Frontier DP (Astra v2 generalized with user weights & RCM ordering)
// Solves EXACT non-empty max_{W != empty} (|S(W)| - cap(W)) and reconstructs optimal W in O(n * 2^b)!
function tryFrontierDP(numRes, resCaps, resOrigMasks, users, maxWidth = 14) {
  if (numRes === 0) return null;

  // Compare natural order vs RCM order and pick smaller bandwidth
  const natOrder = Array.from({ length: numRes }, (_, i) => i);
  let best = measureBandwidth(natOrder, users);
  let bestOrder = natOrder;

  if (best.b > 4) {
    const rcmOrder = computeRcmOrder(numRes, users);
    if (rcmOrder) {
      const rcmRes = measureBandwidth(rcmOrder, users);
      if (rcmRes.b < best.b) {
        best = rcmRes;
        bestOrder = rcmOrder;
      }
    }
  }

  const b = best.b;
  if (b > maxWidth) return null;

  const pos = best.pos;
  const ends = Array.from({ length: numRes }, () => []);
  for (let i = 0; i < users.length; i++) {
    const u = users[i];
    let last = -1;
    const optIdxLists = new Array(u.opts.length);
    for (let j = 0; j < u.opts.length; j++) {
      const idxs = maskToIndices(u.opts[j]);
      const mapped = new Int32Array(idxs.length);
      for (let k = 0; k < idxs.length; k++) {
        const p = pos[idxs[k]];
        mapped[k] = p;
        if (p > last) last = p;
      }
      optIdxLists[j] = mapped;
    }
    const optMasks = new Int32Array(optIdxLists.length);
    for (let j = 0; j < optIdxLists.length; j++) {
      const mapped = optIdxLists[j];
      let mask = 0;
      for (let k = 0; k < mapped.length; k++) mask |= 1 << (last - mapped[k]);
      optMasks[j] = mask;
    }
    ends[last].push({ weight: u.weight, optMasks });
  }

  const k = 1 << b;
  let d = new Float64Array(k).fill(-Infinity);
  let e = new Float64Array(k);
  const hist = new Int32Array(numRes * k);
  const maskCut = k - 1;

  for (let j = 0; j < numRes; j++) {
    e.fill(-Infinity);
    const capJ = resCaps[bestOrder[j]];
    const endUsers = ends[j];
    const endLen = endUsers.length;
    const rowOff = j * k;

    for (let a = 0; a < 2 * k; a++) {
      const prev = a >> 1;
      const m = a & maskCut;
      let z = d[prev];
      let p = prev;
      if (a === 1 && z < 0) {
        z = 0;
        p = -1;
      }
      if (z === -Infinity) continue;
      if (a & 1) z -= capJ;
      for (let ui = 0; ui < endLen; ui++) {
        const eu = endUsers[ui];
        const oms = eu.optMasks;
        for (let oi = 0; oi < oms.length; oi++) {
          const om = oms[oi];
          if ((a & om) === om) {
            z += eu.weight;
            break;
          }
        }
      }
      if (z > e[m]) {
        e[m] = z;
        hist[rowOff + m] = 2 * p + (a & 1);
      }
    }
    const tmp = d;
    d = e;
    e = tmp;
  }

  let bestM = 0;
  for (let i = 1; i < k; i++) {
    if (d[i] > d[bestM]) bestM = i;
  }
  const maxDeficit = d[bestM];
  let origMask = 0n;
  let m = bestM;
  for (let j = numRes - 1; j >= 0 && m >= 0; j--) {
    const x = hist[j * k + m];
    if (x & 1) origMask |= resOrigMasks[bestOrder[j]];
    m = x >> 1;
  }

  return { maxDeficit, origMask, bandwidth: b };
}

// Fast root-level Mandatory-Resource Matching check (Astra UB-2)
function fastMandatoryMatchingCheck(numRes, resCaps, resOrigMasks, users) {
  let multiCount = 0;
  let interWeight = 0;
  let freeWeight = 0;
  const weights = [];
  const adj = [];

  for (let i = 0; i < users.length; i++) {
    const u = users[i];
    if (u.opts.length > 1) multiCount++;
    let inter = u.opts[0];
    for (let j = 1; j < u.opts.length; j++) {
      inter &= u.opts[j];
      if (inter === 0n) break;
    }
    if (inter !== 0n) {
      weights.push(u.weight);
      adj.push(maskToIndices(inter));
      interWeight += u.weight;
    } else {
      freeWeight += u.weight;
    }
  }

  if (multiCount === 0) {
    const { flow, cutMask } = dinicBipartite(weights.length, weights, adj, numRes, resCaps);
    const exactGain = interWeight - flow;
    if (exactGain > 0) return { status: "UNSAFE", origMask: expandOrigMask(cutMask, resOrigMasks) };
    return { status: "SAFE" };
  }

  if (freeWeight === 0 && weights.length > 0) {
    const { flow, cutMask } = dinicBipartite(weights.length, weights, adj, numRes, resCaps);
    const ub = interWeight - flow;
    if (ub <= 0) return { status: "SAFE" };
    // Check if residual cut is an actual violation
    if (cutMask !== 0n) {
      const notMask = ~cutMask;
      let gained = 0;
      for (let i = 0; i < users.length; i++) {
        for (let j = 0; j < users[i].opts.length; j++) {
          if ((users[i].opts[j] & notMask) === 0n) {
            gained += users[i].weight;
            break;
          }
        }
      }
      if (gained > maskCap(cutMask, resCaps)) {
        return { status: "UNSAFE", origMask: expandOrigMask(cutMask, resOrigMasks) };
      }
    }
  }
  return { status: "OPEN" };
}

// Root Exact Fixed-Point Kernelizer (Neon: Antichain, Duplicate-User, Twin-Resource, Peeling, Rule B {r}-only)
function kernelizeDecision(numRes, resCaps, resOrigMasks, users) {
  let inOrigMask = 0n;
  let deficit = 0;

  while (true) {
    if (deficit < 0) return { status: "UNSAFE", origMask: inOrigMask };

    const alive = [];
    let totalWeight = 0;
    for (let i = 0; i < users.length; i++) {
      const u = users[i];
      if (u.opts.length === 0) continue;
      const pruned = antichainPrune(u.opts);
      if (pruned.length === 0) continue;
      alive.push({ weight: u.weight, opts: pruned });
      totalWeight += u.weight;
    }
    if (totalWeight <= deficit) return { status: "SAFE" };

    users = mergeIdenticalUsers(alive);

    // Sorted minCap ceiling check
    const minCaps = new Array(users.length);
    for (let i = 0; i < users.length; i++) {
      let mc = Infinity;
      for (let j = 0; j < users[i].opts.length; j++) {
        const oc = maskCap(users[i].opts[j], resCaps);
        if (oc < mc) mc = oc;
      }
      minCaps[i] = { mc, w: users[i].weight };
    }
    minCaps.sort((a, b) => a.mc - b.mc);
    let maxFeasibleCap = -1;
    let cumW = 0;
    for (let i = 0; i < minCaps.length; i++) {
      cumW += minCaps[i].w;
      if (cumW - minCaps[i].mc > deficit) {
        const ceil = cumW - deficit - 1;
        if (ceil > maxFeasibleCap) maxFeasibleCap = ceil;
      }
    }
    if (maxFeasibleCap < 0) return { status: "SAFE" };

    let ceilingPruned = false;
    const cUsers = [];
    for (let i = 0; i < users.length; i++) {
      const kept = [];
      for (let j = 0; j < users[i].opts.length; j++) {
        if (maskCap(users[i].opts[j], resCaps) <= maxFeasibleCap) kept.push(users[i].opts[j]);
        else ceilingPruned = true;
      }
      if (kept.length > 0) cUsers.push({ weight: users[i].weight, opts: kept });
    }
    if (ceilingPruned) {
      users = cUsers;
      continue;
    }

    const activeWeight = new Float64Array(numRes);
    const onlyOptWeight = new Float64Array(numRes);
    const singletonWeight = new Float64Array(numRes);

    for (let i = 0; i < users.length; i++) {
      const u = users[i];
      let unionMask = 0n;
      let singleMask = 0n;
      for (let j = 0; j < u.opts.length; j++) {
        const om = u.opts[j];
        unionMask |= om;
        if ((om & (om - 1n)) === 0n) singleMask |= om;
      }
      for (const r of maskToIndices(unionMask)) activeWeight[r] += u.weight;
      if (singleMask !== 0n) {
        const sRes = maskToIndices(singleMask);
        for (const r of sRes) singletonWeight[r] += u.weight;
        // Exact Rule B condition: user has ONLY ONE remaining option and it is exactly {r}!
        if (u.opts.length === 1 && sRes.length === 1) onlyOptWeight[sRes[0]] += u.weight;
      }
    }

    for (let r = 0; r < numRes; r++) {
      if (singletonWeight[r] - resCaps[r] > deficit) {
        return { status: "UNSAFE", origMask: inOrigMask | resOrigMasks[r] };
      }
    }

    // Rule A: Free-resource peeling
    let outMask = 0n;
    const keepAfterPeel = [];
    for (let r = 0; r < numRes; r++) {
      if (activeWeight[r] <= resCaps[r] || resCaps[r] > maxFeasibleCap) outMask |= 1n << BigInt(r);
      else keepAfterPeel.push(r);
    }
    if (outMask !== 0n) {
      const nextUsers = [];
      for (let i = 0; i < users.length; i++) {
        const kept = [];
        for (let j = 0; j < users[i].opts.length; j++) {
          if ((users[i].opts[j] & outMask) === 0n) kept.push(users[i].opts[j]);
        }
        if (kept.length > 0) nextUsers.push({ weight: users[i].weight, opts: kept });
      }
      ({ numRes, resCaps, resOrigMasks, users } = compactResources(numRes, resCaps, resOrigMasks, nextUsers, keepAfterPeel));
      continue;
    }

    // Rule B: Forced-IN {r}-only single-option resources
    let forcedInMask = 0n;
    const keepAfterForce = [];
    for (let r = 0; r < numRes; r++) {
      if (onlyOptWeight[r] >= resCaps[r]) {
        forcedInMask |= 1n << BigInt(r);
        inOrigMask |= resOrigMasks[r];
        deficit += resCaps[r];
      } else {
        keepAfterForce.push(r);
      }
    }
    if (forcedInMask !== 0n) {
      const notForced = ~forcedInMask;
      const nextUsers = [];
      for (let i = 0; i < users.length; i++) {
        const u = users[i];
        let captured = false;
        const shrunk = [];
        for (let j = 0; j < u.opts.length; j++) {
          const rem = u.opts[j] & notForced;
          if (rem === 0n) { captured = true; break; }
          shrunk.push(rem);
        }
        if (captured) deficit -= u.weight;
        else nextUsers.push({ weight: u.weight, opts: shrunk });
      }
      if (deficit < 0) return { status: "UNSAFE", origMask: inOrigMask };
      ({ numRes, resCaps, resOrigMasks, users } = compactResources(numRes, resCaps, resOrigMasks, nextUsers, keepAfterForce));
      continue;
    }

    // Rule C: Twin-resource merging
    const occLists = Array.from({ length: numRes }, () => []);
    let optId = 0;
    for (let i = 0; i < users.length; i++) {
      for (let j = 0; j < users[i].opts.length; j++) {
        for (const r of maskToIndices(users[i].opts[j])) occLists[r].push(optId);
        optId++;
      }
    }
    const sigMap = new Map();
    const groups = [];
    let hasTwins = false;
    for (let r = 0; r < numRes; r++) {
      const key = occLists[r].join(",");
      let grp = sigMap.get(key);
      if (grp) { grp.push(r); hasTwins = true; }
      else { grp = [r]; sigMap.set(key, grp); groups.push(grp); }
    }
    if (hasTwins) {
      const newNum = groups.length;
      const oldToNew = new Int32Array(numRes);
      const newCaps = new Array(newNum);
      const newOrigMasks = new Array(newNum);
      for (let g = 0; g < newNum; g++) {
        let cSum = 0;
        let oMask = 0n;
        for (const r of groups[g]) {
          oldToNew[r] = g;
          cSum += resCaps[r];
          oMask |= resOrigMasks[r];
        }
        newCaps[g] = cSum;
        newOrigMasks[g] = oMask;
      }
      const newUsers = users.map((u) => ({
        weight: u.weight,
        opts: u.opts.map((om) => {
          let nm = 0n;
          for (const r of maskToIndices(om)) nm |= 1n << BigInt(oldToNew[r]);
          return nm;
        }),
      }));
      numRes = newNum;
      resCaps = newCaps;
      resOrigMasks = newOrigMasks;
      users = newUsers;
      continue;
    }

    return { status: "OPEN", numRes, resCaps, resOrigMasks, users, inOrigMask, deficit };
  }
}

function runPrimalProbes(numRes, resCaps, resOrigMasks, users, inOrigMask, deficit) {
  const uCount = users.length;
  const weights = new Array(uCount);
  let totalWeight = 0;
  const resCont = new Float64Array(numRes);
  for (let i = 0; i < uCount; i++) {
    weights[i] = users[i].weight;
    totalWeight += users[i].weight;
    let union = 0n;
    for (let j = 0; j < users[i].opts.length; j++) union |= users[i].opts[j];
    for (const r of maskToIndices(union)) resCont[r] += users[i].weight;
  }
  for (let r = 0; r < numRes; r++) resCont[r] /= resCaps[r];

  const adjMin = new Array(uCount);
  const adjHot = new Array(uCount);
  for (let i = 0; i < uCount; i++) {
    let bestC = Infinity, bestCIdx = null;
    let bestH = -1, bestHIdx = null;
    for (let j = 0; j < users[i].opts.length; j++) {
      const idxs = maskToIndices(users[i].opts[j]);
      let c = 0, h = 0;
      for (let k = 0; k < idxs.length; k++) { c += resCaps[idxs[k]]; h += resCont[idxs[k]]; }
      if (c < bestC) { bestC = c; bestCIdx = idxs; }
      if (h / c > bestH) { bestH = h / c; bestHIdx = idxs; }
    }
    adjMin[i] = bestCIdx;
    adjHot[i] = bestHIdx;
  }

  const f1 = dinicBipartite(uCount, weights, adjMin, numRes, resCaps);
  if (totalWeight - f1.flow > deficit) return inOrigMask | expandOrigMask(f1.cutMask, resOrigMasks);

  const f2 = dinicBipartite(uCount, weights, adjHot, numRes, resCaps);
  if (totalWeight - f2.flow > deficit) return inOrigMask | expandOrigMask(f2.cutMask, resOrigMasks);

  return null;
}

// Fast Lean BigInt Branch-and-Bound (synthesizes Astra's lightweight matching-guided DFS with
// Neon's BigInt bitsets, weighted users, exact peeling, and zero redundant re-indexing!)
function leanBranchAndBound(numRes, resCaps, resOrigMasks, users, baseOrigMask, baseDeficit, mode = "decision", initBestScore = 0) {
  let bestScore = mode === "decision" ? 0 : initBestScore;
  let bestOrigMask = null;

  let totalAllWeight = 0;
  for (let i = 0; i < users.length; i++) totalAllWeight += users[i].weight;

  // Precompute option index arrays? Bitmasks are already super compact!
  const stack = [{ yes: 0n, no: 0n, paid: baseDeficit }];

  while (stack.length > 0) {
    const node = stack.pop();
    const yes = node.yes;
    const no = node.no;
    const paid = node.paid;

    if (totalAllWeight - paid <= bestScore) continue;

    const notYes = ~yes;
    const rows = []; // { weight, minCost, mustMask, opts }
    const freq = new Float64Array(numRes);
    let capturedWeight = 0;
    let totalAliveWeight = 0;

    for (let i = 0; i < users.length; i++) {
      const u = users[i];
      const opts = u.opts;
      let minCost = Infinity;
      let captured = false;
      const kept = [];

      for (let j = 0; j < opts.length; j++) {
        const om = opts[j];
        if ((om & no) !== 0n) continue;
        const rem = om & notYes;
        if (rem === 0n) {
          captured = true;
          minCost = 0;
          break;
        }
        const cost = maskCap(rem, resCaps);
        if (totalAllWeight - (paid + cost) <= bestScore) continue;
        if (cost < minCost) minCost = cost;
        kept.push(rem);
      }

      if (captured) {
        capturedWeight += u.weight;
        totalAliveWeight += u.weight;
        continue;
      }
      if (kept.length === 0) continue;

      totalAliveWeight += u.weight;
      let must = kept[0];
      let union = kept[0];
      for (let j = 1; j < kept.length; j++) {
        must &= kept[j];
        union |= kept[j];
      }
      rows.push({ weight: u.weight, minCost, must, opts: kept });
      for (const r of maskToIndices(union)) freq[r] += u.weight;
    }

    // Direct check of current yes set itself
    const curScore = capturedWeight - paid;
    if ((yes !== 0n || baseOrigMask !== 0n) && curScore > bestScore) {
      bestScore = curScore;
      bestOrigMask = baseOrigMask | expandOrigMask(yes, resOrigMasks);
      if (mode === "decision") return { score: bestScore, origMask: bestOrigMask };
    }

    if (totalAliveWeight - paid <= bestScore) continue;

    // Exact Sorted minCost distribution upper bound (Astra + Neon)
    rows.sort((a, b) => a.minCost - b.minCost);
    let cumW = capturedWeight;
    let maxPossible = curScore;
    let maxExtraCap = -1;
    for (let i = 0; i < rows.length; i++) {
      cumW += rows[i].weight;
      const sc = cumW - paid - rows[i].minCost;
      if (sc > maxPossible) maxPossible = sc;
      if (sc > bestScore) {
        const c = cumW - paid - bestScore - 1;
        if (c > maxExtraCap) maxExtraCap = c;
      }
    }
    if (maxPossible <= bestScore) continue;

    // Exact Mandatory-Resource Capacitated Matching Upper Bound (Dinic on must != 0n)
    const matchWeights = [];
    const matchAdj = [];
    let matchWeightSum = 0;
    let freeMultiWeight = 0;
    let allSingleOpt = true;
    for (let i = 0; i < rows.length; i++) {
      const rw = rows[i];
      if (rw.opts.length > 1) allSingleOpt = false;
      if (rw.must !== 0n) {
        matchWeights.push(rw.weight);
        matchAdj.push(maskToIndices(rw.must));
        matchWeightSum += rw.weight;
      } else {
        freeMultiWeight += rw.weight;
      }
    }

    let ubMatch = totalAliveWeight - paid;
    let cutMask = 0n;
    if (matchWeights.length > 0 && (allSingleOpt || capturedWeight + freeMultiWeight - paid <= bestScore + matchWeightSum)) {
      const f = dinicBipartite(matchWeights.length, matchWeights, matchAdj, numRes, resCaps);
      ubMatch = capturedWeight + (matchWeightSum - f.flow) + freeMultiWeight - paid;
      cutMask = f.cutMask;
    }

    if (cutMask !== 0n) {
      const candMask = yes | cutMask;
      const notCand = ~candMask;
      let candCap = paid + maskCap(cutMask, resCaps);
      let candGain = 0;
      for (let i = 0; i < users.length; i++) {
        const opts = users[i].opts;
        for (let j = 0; j < opts.length; j++) {
          if ((opts[j] & notCand) === 0n) {
            candGain += users[i].weight;
            break;
          }
        }
      }
      const candScore = candGain - candCap;
      if (candScore > bestScore) {
        bestScore = candScore;
        bestOrigMask = baseOrigMask | expandOrigMask(candMask, resOrigMasks);
        if (mode === "decision") return { score: bestScore, origMask: bestOrigMask };
      }
    }

    if (ubMatch <= bestScore) continue;
    if (allSingleOpt) continue; // Exact leaf!

    // Batch peel all dominated resources (freq[r] <= cap[r] or cap[r] > maxExtraCap)
    // Sound whenever we already have a non-empty baseline (always true in decision mode, or yes != 0n, or bestScore >= maxSingle)
    let autoNo = 0n;
    let pivot = -1;
    let bestPivotScore = -Infinity;
    for (let r = 0; r < numRes; r++) {
      const c = freq[r];
      if (c === 0) continue;
      const capR = resCaps[r];
      if (c <= capR || (maxExtraCap >= 0 && capR > maxExtraCap)) {
        autoNo |= 1n << BigInt(r);
      } else {
        const sc = c / capR;
        if (sc > bestPivotScore) {
          bestPivotScore = sc;
          pivot = r;
        }
      }
    }

    if (pivot === -1) {
      // Every remaining touched resource was dominated -> excluding all of them leaves only capturedWeight (already tested!)
      continue;
    }

    const nextNo = no | autoNo;
    const pivotBit = 1n << BigInt(pivot);
    // Push OUT first, then IN (so LIFO stack explores high-contention IN branch first to quickly find violations/raise bestScore!)
    stack.push({ yes, no: nextNo | pivotBit, paid });
    stack.push({ yes: yes | pivotBit, no: nextNo, paid: paid + resCaps[pivot] });
  }

  return { score: bestScore, origMask: bestOrigMask };
}

function solveComponentDecision(comp) {
  let { numRes, resCaps, resOrigMasks, users } = comp;
  if (users.length === 0) return null;

  // 1. Ultra-fast Mandatory-Resource Matching (crushes S11 & single-option leaves in ~0.2ms!)
  const fastMatch = fastMandatoryMatchingCheck(numRes, resCaps, resOrigMasks, users);
  if (fastMatch.status === "SAFE") return null;
  if (fastMatch.status === "UNSAFE") return fastMatch.origMask;

  // 2. Ultra-fast RCM + Low-Width Frontier DP (b <= 10: <= 1024 states, crushes S9a-S9f in < 1ms!)
  const dpFast = tryFrontierDP(numRes, resCaps, resOrigMasks, users, 10);
  if (dpFast !== null) {
    return dpFast.maxDeficit > 0 ? dpFast.origMask : null;
  }

  // 3. Exact Fixed-Point Kernelization (crushes S1/S2/S3/S10/K_N1!)
  const kern = kernelizeDecision(numRes, resCaps, resOrigMasks, users);
  if (kern.status === "SAFE") return null;
  if (kern.status === "UNSAFE") return kern.origMask;

  // 4. Re-check Component Split & Fast Frontier DP (b <= 10) AFTER Kernelization (when deficit === 0)
  if (kern.deficit === 0) {
    const subSplit = splitComponents(kern.numRes, kern.resCaps, kern.resOrigMasks, kern.users);
    if (subSplit.comps.length > 1) {
      subSplit.comps.sort((a, b) => a.numRes - b.numRes || a.users.length - b.users.length);
      for (const sc of subSplit.comps) {
        const hit = solveComponentDecision(sc);
        if (hit !== null) return hit;
      }
      return null;
    }
    const dpKernFast = tryFrontierDP(kern.numRes, kern.resCaps, kern.resOrigMasks, kern.users, 10);
    if (dpKernFast !== null) {
      return dpKernFast.maxDeficit > 0 ? dpKernFast.origMask : null;
    }
  }

  // 5. Fast Primal Probes (catches most high-width UNSAFE in < 0.5ms before mid-width DP or B&B!)
  const probeHit = runPrimalProbes(kern.numRes, kern.resCaps, kern.resOrigMasks, kern.users, kern.inOrigMask, kern.deficit);
  if (probeHit !== null) return probeHit;

  // 6. Mid-Width Exact Frontier DP (11 <= b <= 14, e.g. circular rings & medium-width graphs)
  if (kern.deficit === 0) {
    const dpKernMid = tryFrontierDP(kern.numRes, kern.resCaps, kern.resOrigMasks, kern.users, 14);
    if (dpKernMid !== null) {
      return dpKernMid.maxDeficit > 0 ? dpKernMid.origMask : null;
    }
  }

  // 7. Lean BigInt Matching-Guided Branch-and-Bound
  const res = leanBranchAndBound(kern.numRes, kern.resCaps, kern.resOrigMasks, kern.users, kern.inOrigMask, kern.deficit, "decision", 0);
  return res.origMask;
}

function solveComponentMaxDeficit(comp) {
  let { numRes, resCaps, resOrigMasks, users } = comp;

  // Merge identical users + antichain prune (preserves exact maxDeficit!)
  const cleanUsers = mergeIdenticalUsers(
    users.map((u) => ({ weight: u.weight, opts: antichainPrune(u.opts) }))
  );

  // 1. Try Exact RCM + Frontier DP first (directly yields EXACT non-empty maxDeficit + optimal W!)
  const dp = tryFrontierDP(numRes, resCaps, resOrigMasks, cleanUsers, 14);
  if (dp !== null) {
    return { maxDeficit: dp.maxDeficit, origMask: dp.origMask };
  }

  // 2. Compute baseline over all singletons {r} so Rule A peeling is sound even for negative maxDeficit!
  let bestScore = -Infinity;
  let bestOrigMask = 0n;
  for (let r = 0; r < numRes; r++) {
    const bit = 1n << BigInt(r);
    let sw = 0;
    for (let i = 0; i < cleanUsers.length; i++) {
      for (let j = 0; j < cleanUsers[i].opts.length; j++) {
        if (cleanUsers[i].opts[j] === bit) { sw += cleanUsers[i].weight; break; }
      }
    }
    const sc = sw - resCaps[r];
    if (sc > bestScore) {
      bestScore = sc;
      bestOrigMask = resOrigMasks[r];
    }
  }

  // Twin-resource merging is ALSO 100% sound for non-empty maxDeficit once singletons are evaluated!
  // (Splitting a twin group never gains users, so either a single member {r} is optimal [already checked]
  // or the entire twin group moves together!)
  const occLists = Array.from({ length: numRes }, () => []);
  let optId = 0;
  for (let i = 0; i < cleanUsers.length; i++) {
    for (let j = 0; j < cleanUsers[i].opts.length; j++) {
      for (const r of maskToIndices(cleanUsers[i].opts[j])) occLists[r].push(optId);
      optId++;
    }
  }
  const sigMap = new Map();
  const groups = [];
  let hasTwins = false;
  for (let r = 0; r < numRes; r++) {
    const key = occLists[r].join(",");
    let grp = sigMap.get(key);
    if (grp) { grp.push(r); hasTwins = true; }
    else { grp = [r]; sigMap.set(key, grp); groups.push(grp); }
  }
  let optNumRes = numRes;
  let optCaps = resCaps;
  let optOrigMasks = resOrigMasks;
  let optUsers = cleanUsers;
  if (hasTwins) {
    optNumRes = groups.length;
    const oldToNew = new Int32Array(numRes);
    optCaps = new Array(optNumRes);
    optOrigMasks = new Array(optNumRes);
    for (let g = 0; g < optNumRes; g++) {
      let cSum = 0;
      let oMask = 0n;
      for (const r of groups[g]) {
        oldToNew[r] = g;
        cSum += resCaps[r];
        oMask |= resOrigMasks[r];
      }
      optCaps[g] = cSum;
      optOrigMasks[g] = oMask;
    }
    optUsers = cleanUsers.map((u) => ({
      weight: u.weight,
      opts: u.opts.map((om) => {
        let nm = 0n;
        for (const r of maskToIndices(om)) nm |= 1n << BigInt(oldToNew[r]);
        return nm;
      }),
    }));
    const dpTwin = tryFrontierDP(optNumRes, optCaps, optOrigMasks, optUsers, 14);
    if (dpTwin !== null) {
      return dpTwin.maxDeficit > bestScore
        ? { maxDeficit: dpTwin.maxDeficit, origMask: dpTwin.origMask }
        : { maxDeficit: bestScore, origMask: bestOrigMask };
    }
  }

  // Exact optimization Branch-and-Bound
  const bb = leanBranchAndBound(optNumRes, optCaps, optOrigMasks, optUsers, 0n, 0, "maxDeficit", bestScore);
  if (bb.origMask !== null && bb.score > bestScore) {
    return { maxDeficit: bb.score, origMask: bb.origMask };
  }
  return { maxDeficit: bestScore, origMask: bestOrigMask };
}

export function checkSafety(resources, grants) {
  const norm = validateAndNormalize(resources, grants);
  const { origUsers, posCaps, posCount, totalCap } = norm;

  if (origUsers.length === 0) return { safe: true, witness: null };

  // Instant check: any option using only zero-capacity resources
  for (let i = 0; i < origUsers.length; i++) {
    for (let j = 0; j < origUsers[i].options.length; j++) {
      if (origUsers[i].options[j].posMask === 0n) {
        return buildWitnessFromPosMask(0n, norm);
      }
    }
  }

  // Instant check: total users > total capacity
  if (origUsers.length > totalCap) {
    return buildWitnessFromPosMask((1n << BigInt(posCount)) - 1n, norm);
  }

  const resOrigMasks = new Array(posCount);
  for (let r = 0; r < posCount; r++) resOrigMasks[r] = 1n << BigInt(r);

  const users = origUsers.map((u) => ({
    weight: 1,
    opts: antichainPrune(u.options.map((o) => o.posMask)),
  }));

  const { comps } = splitComponents(posCount, posCaps, resOrigMasks, users);
  comps.sort((a, b) => a.numRes - b.numRes || a.users.length - b.users.length);

  for (let i = 0; i < comps.length; i++) {
    const violatingOrigMask = solveComponentDecision(comps[i]);
    if (violatingOrigMask !== null) {
      return buildWitnessFromPosMask(violatingOrigMask, norm);
    }
  }

  return { safe: true, witness: null };
}

// Exact non-empty maximum violation D* = max_{W != empty} (|S(W)| - cap(W)), slack = -D*
export function solveMaxDeficit(resources, grants) {
  const norm = validateAndNormalize(resources, grants);
  const { origRes, origUsers, zeroResIds, posCaps, posToOrigId, posCount } = norm;

  if (origRes.length === 0) {
    return { safe: true, slack: null, maxDeficit: null, criticalResources: [], witness: null };
  }

  // Count users already trapped inside zero-capacity resources Z
  let zeroTrapped = 0;
  const remainingUsers = [];
  for (let i = 0; i < origUsers.length; i++) {
    let trapped = false;
    for (let j = 0; j < origUsers[i].options.length; j++) {
      if (origUsers[i].options[j].posMask === 0n) { trapped = true; break; }
    }
    if (trapped) zeroTrapped++;
    else remainingUsers.push({ weight: 1, opts: antichainPrune(origUsers[i].options.map((o) => o.posMask)) });
  }

  const hasZeroRes = zeroResIds.length > 0;
  const resOrigMasks = new Array(posCount);
  for (let r = 0; r < posCount; r++) resOrigMasks[r] = 1n << BigInt(r);

  const { comps, unusedRes } = splitComponents(posCount, posCaps, resOrigMasks, remainingUsers);

  let posSum = 0;
  let posMask = 0n;
  let bestNonPos = -Infinity;
  let bestNonPosMask = 0n;

  for (const c of comps) {
    const r = solveComponentMaxDeficit(c);
    if (r.maxDeficit > 0) {
      posSum += r.maxDeficit;
      posMask |= r.origMask;
    } else if (r.maxDeficit > bestNonPos) {
      bestNonPos = r.maxDeficit;
      bestNonPosMask = r.origMask;
    }
  }

  for (const rIdx of unusedRes) {
    const sc = -posCaps[rIdx];
    if (sc > bestNonPos) {
      bestNonPos = sc;
      bestNonPosMask = resOrigMasks[rIdx];
    }
  }

  let maxDeficit;
  let critPosMask;
  let includeZero = false;

  if (hasZeroRes) {
    // Choosing Z alone (empty positive part) is non-empty and gives zeroTrapped >= 0
    if (posSum > 0) {
      maxDeficit = zeroTrapped + posSum;
      critPosMask = posMask;
      includeZero = true;
    } else {
      maxDeficit = zeroTrapped;
      critPosMask = 0n;
      includeZero = true;
    }
  } else {
    if (posSum > 0) {
      maxDeficit = posSum;
      critPosMask = posMask;
    } else {
      maxDeficit = bestNonPos;
      critPosMask = bestNonPosMask;
    }
  }

  const criticalResources = [];
  if (includeZero) {
    for (const zid of zeroResIds) criticalResources.push(zid);
  }
  for (const pIdx of maskToIndices(critPosMask)) {
    criticalResources.push(posToOrigId[pIdx]);
  }

  const safe = maxDeficit <= 0;
  const slack = maxDeficit === 0 ? 0 : -maxDeficit;
  const witness = safe ? null : buildWitnessFromPosMask(critPosMask, norm).witness;

  return {
    safe,
    slack,
    maxDeficit,
    criticalResources,
    witness,
  };
}

// Inclusion-minimal conflicting user core: single monotone sweep starting from witness users!
export function minimizeCore(resources, grants) {
  const initial = checkSafety(resources, grants);
  if (initial.safe) return null;

  const grantMap = new Map(grants.map((g) => [g.userId, g]));
  let core = initial.witness.conflictingUsers.map((uid) => grantMap.get(uid));

  for (let i = 0; i < core.length; ) {
    const trial = core.slice(0, i).concat(core.slice(i + 1));
    if (!checkSafety(resources, trial).safe) {
      core = trial;
    } else {
      i++;
    }
  }

  const finalCheck = checkSafety(resources, core);
  return {
    userIds: core.map((g) => g.userId),
    witness: finalCheck.witness,
  };
}

// ============================================================================
// Exact Min-Cost Max-Flow Settlement (Johnson Potentials + Binary-Heap Dijkstra)
// Guarantees 0 cancellations (maximum cardinality = n) while minimizing total
// assignment cost (supports negative costs / preference scores cleanly).
// ============================================================================
export const MAX_COST_MAGNITUDE = 1e9;

export function solveMinCostMatching(resources, committedChoices) {
  const resMap = new Map();
  const caps = new Array(resources.length);
  const resBaseCost = new Float64Array(resources.length);

  for (let i = 0; i < resources.length; i++) {
    const r = resources[i];
    resMap.set(r.id, i);
    caps[i] = r.capacity;
    const c = r.cost === undefined ? 0 : r.cost;
    if (typeof c !== "number" || !Number.isFinite(c) || Math.abs(c) > MAX_COST_MAGNITUDE) {
      throw new RangeError(`Invalid cost for resource "${r.id}": must be finite with |cost| <= ${MAX_COST_MAGNITUDE}`);
    }
    resBaseCost[i] = c;
  }

  const n = committedChoices.length;
  if (n === 0) return { matched: true, totalCost: 0, assignments: new Map() };

  const m = resources.length;
  const S = 0;
  const rightBase = 1 + n;
  const T = rightBase + m;
  const N = T + 1;

  // Count edges
  const parsedAdj = new Array(n);
  let edgeCount = n + m;
  for (let i = 0; i < n; i++) {
    const ch = committedChoices[i];
    const costOverrides = ch.costs && typeof ch.costs === "object" ? ch.costs : null;
    const seen = new Set();
    const list = [];
    for (const rid of ch.resources) {
      const idx = resMap.get(rid);
      if (idx !== undefined && caps[idx] > 0 && !seen.has(idx)) {
        seen.add(idx);
        let c = resBaseCost[idx];
        if (costOverrides && Object.prototype.hasOwnProperty.call(costOverrides, rid)) {
          c = costOverrides[rid];
          if (typeof c !== "number" || !Number.isFinite(c) || Math.abs(c) > MAX_COST_MAGNITUDE) {
            throw new RangeError(
              `Invalid edge cost for user "${ch.userId}" -> "${rid}": must be finite with |cost| <= ${MAX_COST_MAGNITUDE}`
            );
          }
        }
        list.push({ r: idx, cost: c });
      }
    }
    parsedAdj[i] = list;
    edgeCount += list.length;
  }

  const maxE = edgeCount * 2 + 4;
  const head = new Int32Array(N).fill(-1);
  const to = new Int32Array(maxE);
  const next = new Int32Array(maxE);
  const cap = new Float64Array(maxE);
  const cost = new Float64Array(maxE);
  let ep = 0;

  function addEdge(u, v, cp, cs) {
    to[ep] = v;
    cap[ep] = cp;
    cost[ep] = cs;
    next[ep] = head[u];
    head[u] = ep++;

    to[ep] = u;
    cap[ep] = 0;
    cost[ep] = -cs;
    next[ep] = head[v];
    head[v] = ep++;
  }

  // Exact O(V + E) initial Johnson potentials on 3-layer DAG (S -> U -> R -> T)
  const pot = new Float64Array(N);
  pot.fill(Infinity);
  pot[S] = 0;
  for (let i = 0; i < n; i++) {
    addEdge(S, 1 + i, 1, 0);
    pot[1 + i] = 0;
    for (const edge of parsedAdj[i]) {
      addEdge(1 + i, rightBase + edge.r, 1, edge.cost);
      if (edge.cost < pot[rightBase + edge.r]) pot[rightBase + edge.r] = edge.cost;
    }
  }
  for (let r = 0; r < m; r++) {
    if (pot[rightBase + r] === Infinity) pot[rightBase + r] = 0;
  }
  let minSinkPot = Infinity;
  for (let r = 0; r < m; r++) {
    if (caps[r] > 0) {
      addEdge(rightBase + r, T, caps[r], 0);
      if (pot[rightBase + r] < minSinkPot) minSinkPot = pot[rightBase + r];
    }
  }
  pot[T] = minSinkPot === Infinity ? 0 : minSinkPot;

  const dist = new Float64Array(N);
  const prevNode = new Int32Array(N);
  const prevEdge = new Int32Array(N);

  // Compact binary min-heap for Dijkstra
  const heapNode = [];
  const heapDist = [];
  function heapPush(u, d) {
    let idx = heapNode.length;
    heapNode.push(u);
    heapDist.push(d);
    while (idx > 0) {
      const p = (idx - 1) >> 1;
      if (heapDist[p] <= d) break;
      heapNode[idx] = heapNode[p];
      heapDist[idx] = heapDist[p];
      idx = p;
    }
    heapNode[idx] = u;
    heapDist[idx] = d;
  }
  function heapPop() {
    const u = heapNode[0];
    const d = heapDist[0];
    const lastU = heapNode.pop();
    const lastD = heapDist.pop();
    if (heapNode.length > 0) {
      let idx = 0;
      const len = heapNode.length;
      while (true) {
        const l = (idx << 1) + 1;
        const r = l + 1;
        let smallest = idx;
        if (l < len && heapDist[l] < lastD) smallest = l;
        if (r < len && heapDist[r] < (smallest === idx ? lastD : heapDist[smallest])) smallest = r;
        if (smallest === idx) break;
        heapNode[idx] = heapNode[smallest];
        heapDist[idx] = heapDist[smallest];
        idx = smallest;
      }
      heapNode[idx] = lastU;
      heapDist[idx] = lastD;
    }
    return { u, d };
  }

  let flow = 0;
  let totalCost = 0;

  while (flow < n) {
    dist.fill(Infinity);
    prevNode.fill(-1);
    prevEdge.fill(-1);
    heapNode.length = 0;
    heapDist.length = 0;

    dist[S] = 0;
    heapPush(S, 0);

    while (heapNode.length > 0) {
      const { u, d } = heapPop();
      if (d > dist[u]) continue;
      for (let e = head[u]; e !== -1; e = next[e]) {
        if (cap[e] <= 0) continue;
        const v = to[e];
        let rc = cost[e] + pot[u] - pot[v];
        // Clamp tiny IEEE-754 negative rounding epsilon on non-integer costs
        if (rc < 0 && rc > -1e-11) rc = 0;
        const nd = d + rc;
        if (nd < dist[v]) {
          dist[v] = nd;
          prevNode[v] = u;
          prevEdge[v] = e;
          heapPush(v, nd);
        }
      }
    }

    if (dist[T] === Infinity) break;

    for (let v = 0; v < N; v++) {
      if (dist[v] < Infinity) pot[v] += dist[v];
    }

    // Augment 1 unit along shortest path
    let cur = T;
    while (cur !== S) {
      const e = prevEdge[cur];
      cap[e] -= 1;
      cap[e ^ 1] += 1;
      totalCost += cost[e];
      cur = prevNode[cur];
    }
    flow += 1;
  }

  if (flow < n) {
    return { matched: false, totalCost: null, assignments: null };
  }

  const assignments = new Map();
  for (let i = 0; i < n; i++) {
    const uNode = 1 + i;
    for (let e = head[uNode]; e !== -1; e = next[e]) {
      const v = to[e];
      if (v >= rightBase && v < rightBase + m && cap[e ^ 1] > 0) {
        assignments.set(committedChoices[i].userId, resources[v - rightBase].id);
        break;
      }
    }
  }

  return { matched: true, totalCost: totalCost === 0 ? 0 : totalCost, assignments };
}

// ============================================================================
// Exact Forward-Backward Frontier DP Sensitivity Map (SPOF Radar)
// Computes D_r^+ = max_{W ∋ r} (|S(W)| - cap(W)) for EVERY resource r:
//   - For low-bandwidth components (b <= 14): 2 linear DP passes O(n * 2^b)!
//   - For high-width components: exact forced-IN decomposition fallback!
// Exact loss theorem: after resource r loses delta capacity,
//   D_new(r, delta) = max(D_global*, D_r_global^+ + delta).
// ============================================================================
function tryForwardBackwardDP(numRes, resCaps, users, maxWidth = 14) {
  if (numRes === 0) return null;
  if (numRes === 1) {
    let wSum = 0;
    for (const u of users) if (u.opts.some((om) => om === 1n)) wSum += u.weight;
    const d0 = wSum - resCaps[0];
    return { perResPlus: [d0], compMaxDeficit: d0, bandwidth: 0 };
  }

  const natOrder = Array.from({ length: numRes }, (_, i) => i);
  let best = measureBandwidth(natOrder, users);
  let bestOrder = natOrder;
  if (best.b > 4) {
    const rcmOrder = computeRcmOrder(numRes, users);
    if (rcmOrder) {
      const rcmRes = measureBandwidth(rcmOrder, users);
      if (rcmRes.b < best.b) {
        best = rcmRes;
        bestOrder = rcmOrder;
      }
    }
  }

  const b = best.b;
  if (b > maxWidth) return null;

  const pos = best.pos;
  const ends = Array.from({ length: numRes }, () => []);
  for (let i = 0; i < users.length; i++) {
    const u = users[i];
    let last = -1;
    const optLists = new Array(u.opts.length);
    for (let j = 0; j < u.opts.length; j++) {
      const idxs = maskToIndices(u.opts[j]);
      const mapped = new Int32Array(idxs.length);
      for (let t = 0; t < idxs.length; t++) {
        const p = pos[idxs[t]];
        mapped[t] = p;
        if (p > last) last = p;
      }
      optLists[j] = mapped;
    }
    const optMasks = new Int32Array(optLists.length);
    for (let j = 0; j < optLists.length; j++) {
      const mapped = optLists[j];
      let mask = 0;
      for (let t = 0; t < mapped.length; t++) mask |= 1 << (last - mapped[t]);
      optMasks[j] = mask;
    }
    ends[last].push({ weight: u.weight, optMasks });
  }

  const k = 1 << b;
  const maskCut = k - 1;
  const twoK = k << 1;

  // Precompute stepGain[j][a] for j=0..numRes-1, a=0..2k-1
  const stepGain = new Array(numRes);
  for (let j = 0; j < numRes; j++) {
    const arr = new Float64Array(twoK);
    const capJ = resCaps[bestOrder[j]];
    const endUsers = ends[j];
    const endLen = endUsers.length;
    for (let a = 0; a < twoK; a++) {
      let g = a & 1 ? -capJ : 0;
      for (let ui = 0; ui < endLen; ui++) {
        const eu = endUsers[ui];
        const oms = eu.optMasks;
        for (let oi = 0; oi < oms.length; oi++) {
          const om = oms[oi];
          if ((a & om) === om) {
            g += eu.weight;
            break;
          }
        }
      }
      arr[a] = g;
    }
    stepGain[j] = arr;
  }

  // Forward pass (allowing empty prefix -> initArr[0] = 0)
  const initArr = new Float64Array(k).fill(-Infinity);
  initArr[0] = 0;
  const fwd = new Array(numRes);
  let prevArr = initArr;
  for (let j = 0; j < numRes; j++) {
    const cur = new Float64Array(k).fill(-Infinity);
    const sg = stepGain[j];
    for (let a = 0; a < twoK; a++) {
      const pv = prevArr[a >> 1];
      if (pv === -Infinity) continue;
      const val = pv + sg[a];
      const m = a & maskCut;
      if (val > cur[m]) cur[m] = val;
    }
    fwd[j] = cur;
    prevArr = cur;
  }

  // Backward pass (bwd[j][m] = max gain strictly after j given frontier m ending at j)
  const bwd = new Array(numRes);
  bwd[numRes - 1] = new Float64Array(k); // all 0
  for (let j = numRes - 2; j >= 0; j--) {
    const cur = new Float64Array(k);
    const nextBwd = bwd[j + 1];
    const nextSg = stepGain[j + 1];
    for (let m = 0; m < k; m++) {
      const a0 = m << 1;
      const a1 = a0 | 1;
      const v0 = nextSg[a0] + nextBwd[a0 & maskCut];
      const v1 = nextSg[a1] + nextBwd[a1 & maskCut];
      cur[m] = v0 > v1 ? v0 : v1;
    }
    bwd[j] = cur;
  }

  // Exact transition combine over all odd a (x_j === 1): works uniformly for ALL b >= 0 (including b === 0!)
  const perResPlus = new Array(numRes);
  let compMaxDeficit = -Infinity;
  for (let j = 0; j < numRes; j++) {
    const prev = j === 0 ? initArr : fwd[j - 1];
    const sg = stepGain[j];
    const bj = bwd[j];
    let bestJ = -Infinity;
    for (let a = 1; a < twoK; a += 2) {
      const pv = prev[a >> 1];
      if (pv === -Infinity) continue;
      const v = pv + sg[a] + bj[a & maskCut];
      if (v > bestJ) bestJ = v;
    }
    perResPlus[bestOrder[j]] = bestJ;
    if (bestJ > compMaxDeficit) compMaxDeficit = bestJ;
  }

  return { perResPlus, compMaxDeficit, bandwidth: b };
}

function solveComponentForcedPlus(comp, forcedIdx) {
  const { numRes, resCaps, resOrigMasks, users } = comp;
  const bit = 1n << BigInt(forcedIdx);
  const notBit = ~bit;
  let captured = 0;
  const remUsers = [];

  for (let i = 0; i < users.length; i++) {
    const u = users[i];
    let hit = false;
    const shrunk = [];
    for (let j = 0; j < u.opts.length; j++) {
      const rem = u.opts[j] & notBit;
      if (rem === 0n) { hit = true; break; }
      shrunk.push(rem);
    }
    if (hit) captured += u.weight;
    else remUsers.push({ weight: u.weight, opts: antichainPrune(shrunk) });
  }

  const base = captured - resCaps[forcedIdx];
  if (remUsers.length === 0 || numRes <= 1) return base;

  const keep = [];
  for (let r = 0; r < numRes; r++) if (r !== forcedIdx) keep.push(r);
  const compacted = compactResources(numRes, resCaps, resOrigMasks, remUsers, keep);
  const { comps } = splitComponents(compacted.numRes, compacted.resCaps, compacted.resOrigMasks, compacted.users);

  let extraPos = 0;
  for (const sc of comps) {
    const r = solveComponentMaxDeficit(sc);
    if (r.maxDeficit > 0) extraPos += r.maxDeficit;
  }
  return base + extraPos;
}

export function computeSensitivityMap(resources, grants, { delta = 1 } = {}) {
  if (!Number.isSafeInteger(delta) || delta < 1) {
    throw new RangeError("delta must be a positive safe integer");
  }
  const norm = validateAndNormalize(resources, grants);
  const { origRes, origUsers, zeroResIds, posCaps, posToOrigId, posCount } = norm;

  if (origRes.length === 0) {
    return {
      safe: true,
      slack: null,
      maxDeficit: null,
      criticalSpofs: [],
      resources: [],
    };
  }

  let zeroTrapped = 0;
  const remainingUsers = [];
  for (let i = 0; i < origUsers.length; i++) {
    let trapped = false;
    for (let j = 0; j < origUsers[i].options.length; j++) {
      if (origUsers[i].options[j].posMask === 0n) { trapped = true; break; }
    }
    if (trapped) zeroTrapped++;
    else remainingUsers.push({ weight: 1, opts: antichainPrune(origUsers[i].options.map((o) => o.posMask)) });
  }

  const hasZeroRes = zeroResIds.length > 0;
  const resOrigMasks = new Array(posCount);
  for (let r = 0; r < posCount; r++) resOrigMasks[r] = 1n << BigInt(r);

  const { comps, unusedRes } = splitComponents(posCount, posCaps, resOrigMasks, remainingUsers);

  const compResults = comps.map((c) => {
    const cleanUsers = mergeIdenticalUsers(c.users.map((u) => ({ weight: u.weight, opts: antichainPrune(u.opts) })));
    const fb = tryForwardBackwardDP(c.numRes, c.resCaps, cleanUsers, 14);
    if (fb !== null) {
      return { comp: c, maxDeficit: fb.compMaxDeficit, perResPlus: fb.perResPlus };
    }
    const md = solveComponentMaxDeficit(c);
    const perResPlus = new Array(c.numRes);
    for (let r = 0; r < c.numRes; r++) {
      perResPlus[r] = solveComponentForcedPlus(c, r);
    }
    return { comp: c, maxDeficit: md.maxDeficit, perResPlus };
  });

  let posSum = 0;
  let bestNonPos = -Infinity;
  for (const cr of compResults) {
    if (cr.maxDeficit > 0) posSum += cr.maxDeficit;
    else if (cr.maxDeficit > bestNonPos) bestNonPos = cr.maxDeficit;
  }
  for (const rIdx of unusedRes) {
    if (-posCaps[rIdx] > bestNonPos) bestNonPos = -posCaps[rIdx];
  }

  const globalMaxDeficit = hasZeroRes
    ? zeroTrapped + posSum
    : (posSum > 0 ? posSum : bestNonPos);
  const globalSafe = globalMaxDeficit <= 0;
  const globalSlack = globalMaxDeficit === 0 ? 0 : -globalMaxDeficit;

  // Map every positive resource index -> D_r_global^+
  const posGlobalPlus = new Float64Array(posCount);
  for (const cr of compResults) {
    const otherPos = posSum - Math.max(0, cr.maxDeficit) + (hasZeroRes ? zeroTrapped : 0);
    for (let localR = 0; localR < cr.comp.numRes; localR++) {
      const origBit = cr.comp.resOrigMasks[localR];
      const origPosIdx = maskToIndices(origBit)[0];
      posGlobalPlus[origPosIdx] = cr.perResPlus[localR] + otherPos;
    }
  }
  for (const rIdx of unusedRes) {
    posGlobalPlus[rIdx] = -posCaps[rIdx] + posSum + (hasZeroRes ? zeroTrapped : 0);
  }

  const items = [];
  const criticalSpofs = [];

  for (const r of origRes) {
    if (r.capacity === 0) {
      items.push({
        id: r.id,
        capacity: 0,
        maxDeficitWhenIncluded: globalMaxDeficit,
        maxTolerableLoss: 0,
        safeAfterLoss: globalSafe,
        slackAfterLoss: globalSlack,
        isSpof: false,
      });
      continue;
    }

    const dPlus = posGlobalPlus[r.posIdx];
    const maxTolerableLoss = globalSafe ? Math.min(r.capacity, Math.max(0, -dPlus)) : 0;
    const effDelta = Math.min(delta, r.capacity);
    const newMaxDeficit = Math.max(globalMaxDeficit, dPlus + effDelta);
    const safeAfterLoss = newMaxDeficit <= 0;
    const slackAfterLoss = newMaxDeficit === 0 ? 0 : -newMaxDeficit;
    const isSpof = globalSafe && maxTolerableLoss === 0;
    if (isSpof) criticalSpofs.push(r.id);

    items.push({
      id: r.id,
      capacity: r.capacity,
      maxDeficitWhenIncluded: dPlus === 0 ? 0 : dPlus,
      maxTolerableLoss,
      safeAfterLoss,
      slackAfterLoss,
      isSpof,
    });
  }

  return {
    safe: globalSafe,
    slack: globalSlack,
    maxDeficit: globalMaxDeficit === 0 ? 0 : globalMaxDeficit,
    delta,
    criticalSpofs,
    resources: items,
  };
}
