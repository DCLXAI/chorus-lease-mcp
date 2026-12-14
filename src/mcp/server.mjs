// Standards-compliant Model Context Protocol (MCP) JSON-RPC 2.0 stdio server
// Zero external dependencies; strictly keeps stdout clean for newline-delimited JSON-RPC frames.

import { createInterface } from "node:readline";

const SERVER_INFO = {
  name: "chorus-lease-mcp",
  version: "0.2.0",
};

const SUPPORTED_PROTOCOL_VERSION = "2025-03-26";

export const MCP_TOOLS = [
  {
    name: "chorus_register_resources",
    description:
      "Register managed resources (files, ports, GPUs, test DBs, staging envs) with integer capacities (>= 1), or safely increase capacity of existing resources.",
    inputSchema: {
      type: "object",
      required: ["resources"],
      properties: {
        resources: {
          type: "array",
          minItems: 1,
          items: {
            oneOf: [
              { type: "string", minLength: 1 },
              {
                type: "object",
                required: ["id"],
                properties: {
                  id: { type: "string", minLength: 1 },
                  capacity: { type: "integer", minimum: 1, default: 1 },
                  cost: { type: "number", default: 0 },
                  tags: { type: "array", items: { type: "string" } },
                  paths: { type: "array", items: { type: "string", minLength: 1 } },
                },
              },
            ],
          },
        },
      },
    },
  },
  {
    name: "chorus_reserve_lease",
    description:
      "Atomically request an Option-Set Capability Lease for an agent. Guarantees ∀ future choices → ∃ conflict-free matching across all active leases. Returns a signed HMAC leaseToken on admission, or an exact adversarial counterexample witness + safeSubset suggestion on rejection.",
    inputSchema: {
      type: "object",
      required: ["agentId", "options"],
      properties: {
        agentId: { type: "string", minLength: 1 },
        options: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["name", "resources"],
            properties: {
              name: { type: "string", minLength: 1 },
              resources: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
              costs: { type: "object", additionalProperties: { type: "number" } },
            },
          },
        },
        ttlMs: { type: "integer", minimum: 1000 },
        suggestSafeSubset: { type: "boolean", default: true },
      },
    },
  },
  {
    name: "chorus_can_admit",
    description:
      "Pure non-mutating check: determines whether granting an agent this option set preserves universal safety across all active leases.",
    inputSchema: {
      type: "object",
      required: ["agentId", "options"],
      properties: {
        agentId: { type: "string", minLength: 1 },
        options: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["name", "resources"],
            properties: {
              name: { type: "string", minLength: 1 },
              resources: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
              costs: { type: "object", additionalProperties: { type: "number" } },
            },
          },
        },
      },
    },
  },
  {
    name: "chorus_maximize_freedom",
    description:
      "Compute the unique maximum safe subset of candidate options that can be granted to a new agent without breaking any existing agent's CHORUS guarantee.",
    inputSchema: {
      type: "object",
      required: ["agentId", "candidateOptions"],
      properties: {
        agentId: { type: "string", minLength: 1 },
        candidateOptions: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["name", "resources"],
            properties: {
              name: { type: "string", minLength: 1 },
              resources: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
              costs: { type: "object", additionalProperties: { type: "number" } },
            },
          },
        },
      },
    },
  },
  {
    name: "chorus_commit_choice",
    description:
      "Commit an active ISSUED lease to a single chosen option (ISSUED -> CHOSEN). Coordination-free, idempotent on the same option, monotonically frees headroom for peers.",
    inputSchema: {
      type: "object",
      required: ["optionName"],
      properties: {
        leaseId: { type: "string", minLength: 1 },
        agentId: { type: "string", minLength: 1 },
        optionName: { type: "string", minLength: 1 },
        leaseToken: { type: "string" },
      },
    },
  },
  {
    name: "chorus_return_lease",
    description:
      "Submit an explicit return receipt for an uncommitted ISSUED lease (ISSUED -> RETURNED) so capacity can be safely reclaimed via chorus_revoke_lease.",
    inputSchema: {
      type: "object",
      properties: {
        leaseId: { type: "string", minLength: 1 },
        agentId: { type: "string", minLength: 1 },
        leaseToken: { type: "string" },
      },
    },
  },
  {
    name: "chorus_revoke_lease",
    description:
      "Reclaim a RETURNED or EXPIRED lease (refuses unilateral revocation of active offline ISSUED or CHOSEN/BOUND leases).",
    inputSchema: {
      type: "object",
      properties: {
        leaseId: { type: "string", minLength: 1 },
        agentId: { type: "string", minLength: 1 },
      },
    },
  },
  {
    name: "chorus_complete_lease",
    description:
      "Mark a committed or bound agent's task complete (CHOSEN/BOUND -> COMPLETED), cleanly releasing its resources for subsequent agents.",
    inputSchema: {
      type: "object",
      properties: {
        leaseId: { type: "string", minLength: 1 },
        agentId: { type: "string", minLength: 1 },
        leaseToken: { type: "string" },
      },
    },
  },
  {
    name: "chorus_renew_lease",
    description:
      "Extend the TTL of an active non-expired lease and receive a refreshed HMAC-signed leaseToken.",
    inputSchema: {
      type: "object",
      properties: {
        leaseId: { type: "string", minLength: 1 },
        agentId: { type: "string", minLength: 1 },
        leaseToken: { type: "string" },
        ttlMs: { type: "integer", minimum: 1000 },
      },
    },
  },
  {
    name: "chorus_settle",
    description:
      "Compute exact zero-cancellation concrete resource assignments. Supports Min-Cost Max-Flow optimization (optimizeCost=true) using resource/option costs. Use preview=true for tentative matching; preview=false binds all active leases once every agent is committed.",
    inputSchema: {
      type: "object",
      properties: {
        preview: { type: "boolean", default: false },
        optimizeCost: { type: "boolean", default: true },
      },
    },
  },
  {
    name: "chorus_delegate_lease",
    description:
      "Strictly attenuate and transfer an active ISSUED/CHOSEN lease to a child agent with a subset of parent options (C_child ⊆ C_parent) and TTL <= parent remaining TTL. O(1) provably safe capability attenuation with cryptographic provenance.",
    inputSchema: {
      type: "object",
      required: ["childAgentId", "optionNames"],
      properties: {
        parentLeaseId: { type: "string", minLength: 1 },
        parentAgentId: { type: "string", minLength: 1 },
        parentLeaseToken: { type: "string" },
        childAgentId: { type: "string", minLength: 1 },
        optionNames: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
        ttlMs: { type: "integer", minimum: 1000 },
      },
    },
  },
  {
    name: "chorus_sensitivity_map",
    description:
      "SPOF Radar: computes exact maxTolerableLoss, slackAfterLoss, and critical single-point-of-failure resources across the entire resource pool in a single call (using O(n * 2^b) Forward-Backward Frontier DP for low-bandwidth topologies).",
    inputSchema: {
      type: "object",
      properties: {
        delta: { type: "integer", minimum: 1, default: 1 },
      },
    },
  },
  {
    name: "chorus_simulate_loss",
    description:
      "Sensitivity analysis: test whether all active CHORUS guarantees survive if a specific resource loses `delta` capacity (e.g., node failure or maintenance).",
    inputSchema: {
      type: "object",
      required: ["resourceId"],
      properties: {
        resourceId: { type: "string", minLength: 1 },
        delta: { type: "integer", minimum: 1, default: 1 },
      },
    },
  },
  {
    name: "chorus_analyze_safety",
    description:
      "Return full global safety state: exact slack, critical bottleneck resources, active leases, and (if unsafe) inclusion-minimal conflicting agent core.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

export const MCP_RESOURCES = [
  {
    uri: "chorus://state",
    name: "CHORUS Broker State",
    description: "Current resources, active/historical leases, and stateVersion.",
    mimeType: "application/json",
  },
  {
    uri: "chorus://analysis",
    name: "CHORUS Safety Analysis",
    description: "Live exact slack, critical bottleneck resources, and active lease summary.",
    mimeType: "application/json",
  },
  {
    uri: "chorus://audit",
    name: "CHORUS Audit Log",
    description: "Recent lease issuance, commit, online-binding, delegation, expiry, and revocation events.",
    mimeType: "application/json",
  },
  {
    uri: "chorus://sensitivity",
    name: "CHORUS SPOF Sensitivity Map",
    description: "Per-resource failure threshold (maxTolerableLoss) and critical SPOF list.",
    mimeType: "application/json",
  },
];

export class ChorusMcpServer {
  #broker;
  #initialized = false;

  constructor(broker) {
    this.#broker = broker;
  }

  #dispatchTool(name, args = {}) {
    const b = this.#broker;
    switch (name) {
      case "chorus_register_resources":
        return b.registerResources(args.resources);
      case "chorus_reserve_lease":
        return b.reserveLease(args.agentId, args.options, {
          ttlMs: args.ttlMs,
          suggestSafeSubset: args.suggestSafeSubset !== false,
        });
      case "chorus_can_admit":
        return b.canAdmit(args.agentId, args.options);
      case "chorus_maximize_freedom":
        return b.maximizeFreedom(args.agentId, args.candidateOptions);
      case "chorus_commit_choice":
        return b.commitChoice({
          leaseId: args.leaseId,
          agentId: args.agentId,
          optionName: args.optionName,
          leaseToken: args.leaseToken,
        });
      case "chorus_return_lease":
        return b.returnLease({
          leaseId: args.leaseId,
          agentId: args.agentId,
          leaseToken: args.leaseToken,
        });
      case "chorus_revoke_lease":
        return b.revokeLease({ leaseId: args.leaseId, agentId: args.agentId });
      case "chorus_complete_lease":
        return b.completeLease({
          leaseId: args.leaseId,
          agentId: args.agentId,
          leaseToken: args.leaseToken,
        });
      case "chorus_renew_lease":
        return b.renewLease({
          leaseId: args.leaseId,
          agentId: args.agentId,
          leaseToken: args.leaseToken,
          ttlMs: args.ttlMs,
        });
      case "chorus_settle":
        return b.settle({
          preview: Boolean(args.preview),
          optimizeCost: args.optimizeCost !== false,
        });
      case "chorus_delegate_lease":
        return b.delegateLease({
          parentLeaseId: args.parentLeaseId,
          parentAgentId: args.parentAgentId,
          parentLeaseToken: args.parentLeaseToken,
          childAgentId: args.childAgentId,
          optionNames: args.optionNames,
          ttlMs: args.ttlMs,
        });
      case "chorus_sensitivity_map":
        return b.sensitivityMap({ delta: args.delta ?? 1 });
      case "chorus_simulate_loss":
        return b.simulateResourceLoss(args.resourceId, args.delta ?? 1);
      case "chorus_analyze_safety":
        return b.analyzeSafety();
      default:
        throw Object.assign(new Error(`Unknown tool: ${name}`), { rpcCode: -32601 });
    }
  }

  handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: msg && msg.id !== undefined ? msg.id : null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 Request" },
      };
    }

    const isNotification = msg.id === undefined;

    try {
      let result;
      switch (msg.method) {
        case "initialize": {
          this.#initialized = true;
          const requestedVersion = msg.params && typeof msg.params.protocolVersion === "string"
            ? msg.params.protocolVersion
            : SUPPORTED_PROTOCOL_VERSION;
          result = {
            protocolVersion: requestedVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: SERVER_INFO,
          };
          break;
        }
        case "notifications/initialized":
          return null;
        case "ping":
          result = {};
          break;
        case "tools/list":
          result = { tools: MCP_TOOLS };
          break;
        case "tools/call": {
          const toolName = msg.params && msg.params.name;
          const toolArgs = (msg.params && msg.params.arguments) || {};
          try {
            const data = this.#dispatchTool(toolName, toolArgs);
            result = {
              content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
              structuredContent: data,
              isError: false,
            };
          } catch (toolErr) {
            if (toolErr && toolErr.rpcCode === -32601) throw toolErr;
            result = {
              content: [{ type: "text", text: JSON.stringify({ error: toolErr.message }) }],
              isError: true,
            };
          }
          break;
        }
        case "resources/list":
          result = { resources: MCP_RESOURCES };
          break;
        case "resources/read": {
          const uri = msg.params && msg.params.uri;
          let payload;
          if (uri === "chorus://state") payload = this.#broker.getStateSnapshot();
          else if (uri === "chorus://analysis") payload = this.#broker.analyzeSafety();
          else if (uri === "chorus://audit") payload = this.#broker.getAuditLog(100);
          else if (uri === "chorus://sensitivity") payload = this.#broker.sensitivityMap({ delta: 1 });
          else throw Object.assign(new Error(`Unknown resource URI: ${uri}`), { rpcCode: -32002 });

          result = {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(payload, null, 2) }],
          };
          break;
        }
        default:
          if (isNotification) return null;
          return {
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: `Method not found: ${msg.method}` },
          };
      }

      if (isNotification) return null;
      return { jsonrpc: "2.0", id: msg.id, result };
    } catch (err) {
      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: err && typeof err.rpcCode === "number" ? err.rpcCode : -32603,
          message: err ? err.message : "Internal error",
        },
      };
    }
  }

  startStdio(input = process.stdin, output = process.stdout) {
    const rl = createInterface({ input, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        const errResp = {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        };
        output.write(JSON.stringify(errResp) + "\n");
        return;
      }
      const resp = this.handleMessage(parsed);
      if (resp !== null) {
        output.write(JSON.stringify(resp) + "\n");
      }
    });
    return rl;
  }
}
