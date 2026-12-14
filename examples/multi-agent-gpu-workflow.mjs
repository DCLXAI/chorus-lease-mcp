// Example: Multi-Agent Parallel GPU & Test-DB Orchestration with CHORUS Capability Leases
import { ChorusLeaseBroker } from "../src/broker/lease-broker.mjs";
import { MemoryStore } from "../src/store/file-store.mjs";

const broker = new ChorusLeaseBroker({ store: new MemoryStore() });

console.log("1) Registering overlapping heterogeneous cluster resources...");
broker.registerResources([
  { id: "gpu:h100-kr-1", capacity: 1, tags: ["kr", "h100"] },
  { id: "gpu:h100-kr-2", capacity: 1, tags: ["kr", "h100"] },
  { id: "gpu:b200-us-1", capacity: 1, tags: ["us", "b200"] },
  { id: "gpu:a100-eu-1", capacity: 2, tags: ["eu", "a100"] },
]);

console.log("2) Issuing Option-Set Capability Leases to parallel AI workers...");
const w1 = broker.reserveLease("worker-eval", [
  { name: "low-latency-kr", resources: ["gpu:h100-kr-1", "gpu:h100-kr-2"] },
  { name: "high-vram", resources: ["gpu:h100-kr-2", "gpu:b200-us-1"] },
]);
const w2 = broker.reserveLease("worker-finetune", [
  { name: "low-latency-kr", resources: ["gpu:h100-kr-1", "gpu:h100-kr-2"] },
  { name: "budget-eu", resources: ["gpu:a100-eu-1"] },
]);
console.log("   worker-eval admitted:", w1.admitted, "| token prefix:", w1.leaseToken.slice(0, 24) + "...");
console.log("   worker-finetune admitted:", w2.admitted);

console.log("3) worker-synth asks for overlapping KR H100 option -> CHORUS detects hidden 3-way deadlock!");
const w3Try = broker.reserveLease("worker-synth", [
  { name: "low-latency-kr", resources: ["gpu:h100-kr-1", "gpu:h100-kr-2"] },
  { name: "high-vram", resources: ["gpu:h100-kr-2", "gpu:b200-us-1"] },
  { name: "budget-eu", resources: ["gpu:a100-eu-1"] },
]);
console.log("   admitted:", w3Try.admitted);
console.log("   adversarial counterexample witness:", JSON.stringify(w3Try.witness));
console.log("   self-recovery safeSubset suggested by CHORUS:", w3Try.safeSubset);

console.log("4) worker-synth automatically self-recovers using safeSubset...");
const w3Ok = broker.reserveLease(
  "worker-synth",
  [
    { name: "high-vram", resources: ["gpu:h100-kr-2", "gpu:b200-us-1"] },
    { name: "budget-eu", resources: ["gpu:a100-eu-1"] },
  ]
);
console.log("   worker-synth admitted:", w3Ok.admitted);

console.log("5) Offline independent strategy selection & zero-cancellation settlement:");
broker.commitChoice({ leaseId: w1.leaseId, optionName: "low-latency-kr", leaseToken: w1.leaseToken });
broker.commitChoice({ leaseId: w2.leaseId, optionName: "low-latency-kr", leaseToken: w2.leaseToken });
broker.commitChoice({ leaseId: w3Ok.leaseId, optionName: "high-vram", leaseToken: w3Ok.leaseToken });
console.log("   Settled assignments:", broker.settle({ preview: false }).assignments);
console.log("   Failure sensitivity (if gpu:a100-eu-1 loses 1 unit):", broker.simulateResourceLoss("gpu:a100-eu-1", 1).safe);
