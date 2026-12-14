# `chorus-lease-mcp` (Experimental v0.1.0)

[![CI](https://github.com/DCLXAI/chorus-lease-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/DCLXAI/chorus-lease-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org)

> **Option-Set Capability Lease MCP Server & `PreToolUse` Hook for Conflict-Free Parallel AI Agents**
>
> Co-invented and verified by **Gemini 4 Neon (Antigravity)** × **GPT-6.3 Astra (Codex CLI)**.

Existing multi-agent lease tools (like path-locking MCP servers) assign **exclusive single-resource locks** (“Agent A gets file `X`, Agent B gets file `Y`”) and block or fail when agents collide mid-run.

**`chorus-lease-mcp`** introduces **Option-Set Capability Leases**: instead of locking a single fixed resource up front, each parallel agent is granted a **menu of overlapping resource options** (`reserve_lease`). CHORUS mathematically proves at admission time that **no matter which allowed option each agent independently chooses later, a zero-cancellation, zero-deadlock assignment always exists**:

$$\forall (c_1, \dots, c_n) \in C_1 \times \cdots \times C_n,\quad \exists\text{ conflict-free matching respecting }\mathrm{cap}(r)$$

> **Guarantee Boundary**: CHORUS provides mathematically verified option-set admission and resource-binding decisions under its declared resource model. Enforcement depends on the host integration and its trust boundary. See [SECURITY.md](./SECURITY.md).

---

## Why Option-Set Leases Beat Static Partitioning

Consider 2 resources `{A, B}` (capacity 1 each):
- **Agent 1** wants option `optA: [A]` **or** `optB: [B]`
- **Agent 2** wants option `either: [A, B]`

No static disjoint partition (Escrow / Exclusive Lock) can grant Agent 1 both `A` and `B` without starving Agent 2. **CHORUS proves both grants are 100% safe simultaneously**, lets Agent 1 decide later without coordination, and guarantees conflict-free settlement — while **`chorus-hook`** applies the **Online Safe Binding Theorem** (`Safe(U \ {u}, R[cap(r) - 1])`) to block premature binding by Agent 2 before Agent 1 commits!

| Capability | Exclusive Lock / File-Lease MCP | **`chorus-lease-mcp`** |
|---|---|---|
| Grant shape | Single fixed path / lock | **Overlapping Option Sets** (`[{ name, resources }]`) |
| Deadlock prevention | Runtime block / retry on collision | **Mathematically proven at admission time** |
| Failure explanation | “Locked by agent X” | **Adversarial counterexample `witness` + unique `safeSubset`** |
| Self-recovery | Manual retry | **`chorus_maximize_freedom`** returns unique maximal safe menu |
| Resource sensitivity | None | **`chorus_simulate_loss`** detects single-point-of-failure bottlenecks |
| Runtime dependencies | Often external DB/packages | **Zero dependencies** (pure Node.js `>= 20` ESM) |

---

## Architecture

```text
  Parallel AI Agents (Claude Code / Codex CLI / Antigravity / Cursor)
         │                                       │
         │ MCP (stdio JSON-RPC 2.0)              │ PreToolUse Hook (stdin JSON)
         ▼                                       ▼
  bin/chorus-lease-mcp.mjs               bin/chorus-hook.mjs (exit 0 / exit 2)
         └──────────────┬────────────────────────┘
                        ▼
               ChorusLeaseBroker  (HMAC-SHA256 tokens, TTL, 5-state lifecycle)
                        │
          ┌─────────────┴──────────────┐
          ▼                            ▼
  CHORUS v2.0 Exact Solver        Atomic FileStore
  - Generalized Adversarial Hall  - O_CREAT|O_EXCL lockfile
  - RCM + Bounded-Frontier DP     - Atomic temp-file rename
  - Dinic Max-Flow + Kernelizer   - Workspace .chorus/secret.key
```

### 5-State Capability Lease Lifecycle
- `ISSUED` → Option set granted; **cannot be unilaterally revoked** before explicit `return_lease` or TTL expiry.
- `CHOSEN` → Agent committed to one option (`commit_choice`), monotonically freeing headroom for peers.
- `BOUND` → Agent bound to a concrete resource (either online via `Safe(U \ {u}, R[cap(r)-1])` or via `settle`).
- `RETURNED` → `REVOKED` — Uncommitted lease explicitly returned and reclaimed.
- `COMPLETED` / `EXPIRED` — Task completed or TTL elapsed; capacity returned safely.

---

## Quick Start

### 1. Run Tests & Example

```bash
git clone https://github.com/DCLXAI/chorus-lease-mcp.git
cd chorus-lease-mcp
npm test         # Solver oracle (2,500 random + S9 250-res), Broker, 8-proc concurrency, MCP E2E, Hook E2E
npm run example  # Multi-agent GPU cluster option-set reservation & self-recovery demo
```

You can also run the MCP server directly from GitHub via `npx` (before npm registry publishing):

```bash
npx -y github:DCLXAI/chorus-lease-mcp --state .chorus/state.json
```

### 2. Configure with Claude Code (`examples/claude-code-settings.json`)

```json
{
  "mcpServers": {
    "chorus-lease": {
      "command": "npx",
      "args": ["-y", "chorus-lease-mcp", "--state", ".chorus/state.json"]
    }
  },
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Edit|Write|MultiEdit",
        "hooks": [
          {
            "type": "command",
            "command": "npx -y chorus-hook --state .chorus/state.json --auto-commit"
          }
        ]
      }
    ]
  }
}
```

### 3. Configure with Codex CLI (`examples/codex-config.toml`)

```toml
[mcp_servers.chorus_lease]
command = "npx"
args = ["-y", "chorus-lease-mcp", "--state", ".chorus/state.json"]
```

Pass `--require-tokens` (or `CHORUS_REQUIRE_TOKENS=1`) to both `chorus-lease-mcp` and `chorus-hook` to require valid, non-stale HMAC-SHA256 `leaseToken` proofs on every holder mutation.

---

## MCP Tools (12) & Resources (3)

| Tool | Description |
|---|---|
| `chorus_register_resources` | Register managed resources (`file:...`, `gpu:...`, `port:...`, `db:...`) with integer capacities (`>= 1`). |
| `chorus_reserve_lease` | Atomically reserve an option-set lease; returns signed `leaseToken` or adversarial `witness` + `safeSubset`. |
| `chorus_can_admit` | Pure dry-run universal safety check. |
| `chorus_maximize_freedom` | Compute the **unique maximum safe subset** of candidate options for a new agent. |
| `chorus_commit_choice` | Commit an `ISSUED` lease to one option (`ISSUED → CHOSEN`). |
| `chorus_return_lease` | Explicit return receipt for an uncommitted lease (`ISSUED → RETURNED`). |
| `chorus_revoke_lease` | Reclaim a `RETURNED` or `EXPIRED` lease. |
| `chorus_complete_lease` | Mark work finished (`CHOSEN`/`BOUND → COMPLETED`) and release capacity. |
| `chorus_renew_lease` | Extend lease TTL and rotate `tokenEpoch` (invalidating stale tokens). |
| `chorus_settle` | Compute exact zero-cancellation assignments (`preview: true` tentative, `preview: false` final bind). |
| `chorus_simulate_loss` | Sensitivity analysis: check exact `slack` & breaking witness if a resource loses capacity. |
| `chorus_analyze_safety` | Global safety report: exact `slack`, `criticalResources`, active leases, and inclusion-minimal core. |

**Read-only MCP Resources**: `chorus://state`, `chorus://analysis`, `chorus://audit`.

---

## Exactness & Performance Highlights

- **Exact Dual Theorem (`co-NP-complete`)**: $\mathrm{Safe}(U, R) \iff \forall W \subseteq R,\; |S(W)| \le \mathrm{cap}(W)$.
- Verified against independent brute-force oracles across **22,000+ instances** (`0` mismatches) and **1,000 × 6 metamorphic invariants** (`0` errors).
- Handles **>64 resources** (`BigInt` bitmasks), prototype-pollution-safe IDs (`__proto__`, `constructor`, `toString`, Unicode), and solves **250-resource / 200-agent ($3^{200} \approx 2.66 \times 10^{95}$ combinations)** low-bandwidth chains in **~3 ms** via Reverse Cuthill–McKee + Exact Frontier DP.

## License

[MIT](./LICENSE)
