// Example (v0.2.0): Glob Module Bundles + Attenuated Sub-Lease Delegation + SPOF Radar + Min-Cost Settlement
import { ChorusLeaseBroker } from "../src/broker/lease-broker.mjs";
import { MemoryStore } from "../src/store/file-store.mjs";

const broker = new ChorusLeaseBroker({ store: new MemoryStore(), requireTokens: true });

console.log("1) Registering glob-scoped code modules with operational costs...");
broker.registerResources([
  { id: "module:auth", capacity: 1, cost: 2, paths: ["src/auth/**"] },
  { id: "module:billing", capacity: 1, cost: 5, paths: ["src/billing/**"] },
  { id: "module:api", capacity: 1, cost: 1, paths: ["src/api/**"] },
]);

console.log("2) Lead orchestrator reserves a flexible option-set lease over auth + billing...");
const lead = broker.reserveLease("lead-orchestrator", [
  { name: "work-auth", resources: ["module:auth"] },
  { name: "work-billing", resources: ["module:billing"] },
], { ttlMs: 120_000 });

const peer = broker.reserveLease("api-worker", [
  {
    name: "any-backend",
    resources: ["module:billing", "module:api"],
    costs: { "module:api": -2, "module:billing": 5 }, // prefers api module
  },
], { ttlMs: 120_000 });

console.log("   lead admitted:", lead.admitted, "| api-worker admitted:", peer.admitted);

console.log("3) Cluster-wide SPOF Sensitivity Map (Forward-Backward DP):");
const radar = broker.sensitivityMap({ delta: 1 });
console.log("   safe:", radar.safe, "| slack:", radar.slack, "| criticalSpofs:", radar.criticalSpofs);

console.log("4) Lead strictly attenuates & delegates ONLY 'work-auth' to sub-agent (O(1) safe)...");
const sub = broker.delegateLease({
  parentLeaseId: lead.leaseId,
  parentLeaseToken: lead.leaseToken,
  childAgentId: "auth-specialist",
  optionNames: ["work-auth"],
  ttlMs: 60_000,
});
console.log("   delegated:", sub.delegated, "| child:", sub.agentId, "| delegatedFrom:", sub.delegatedFrom);

console.log("5) Glob path resolution & Online Safe Binding via sub-agent token:");
const matchedIds = broker.resolveManagedFileResources("src/auth/oauth/pkce.ts");
console.log("   'src/auth/oauth/pkce.ts' resolves to:", matchedIds);
const hookAuth = broker.authorizeToolAccess({
  agentId: "auth-specialist",
  resourceId: matchedIds[0],
  leaseToken: sub.leaseToken,
  autoCommit: true,
});
console.log("   auth-specialist edit allowed:", hookAuth.allowed, "| boundResource:", hookAuth.boundResource);

console.log("6) Exact Min-Cost Settlement for remaining uncommitted worker:");
const settled = broker.settle({ preview: false, optimizeCost: true });
console.log("   settled assignments:", settled.assignments, "| totalCost:", settled.totalCost);
