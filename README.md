# `chorus-lease-mcp` (v0.2.0)

[![CI](https://github.com/DCLXAI/chorus-lease-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/DCLXAI/chorus-lease-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org)

> **Option-Set Capability Lease MCP Server, `PreToolUse` Hard Hook & Live SPOF Dashboard for Conflict-Free Parallel AI Agents**
>
> Co-invented and verified by **Gemini 4 Neon (Antigravity)** × **GPT-6.3 Astra (Codex CLI)**.

Existing multi-agent lease tools (like path-locking MCP servers) assign **exclusive single-resource locks** (“Agent A gets file `X`, Agent B gets file `Y`”) and block or fail when agents collide mid-run.

**`chorus-lease-mcp`** introduces **Option-Set Capability Leases**: instead of locking a single fixed resource up front, each parallel agent is granted a **menu of overlapping resource options** (`chorus_reserve_lease`). CHORUS mathematically proves at admission time that **no matter which allowed option each agent independently chooses later, a zero-cancellation, zero-deadlock assignment always exists**:

$$\forall (c_1, \dots, c_n) \in C_1 \times \cdots \times C_n,\quad \exists\text{ conflict-free matching respecting }\mathrm{cap}(r)$$

> **Guarantee Boundary**: CHORUS provides mathematically verified option-set admission and resource-binding decisions under its declared resource model. Enforcement depends on the host integration and its trust boundary. See [SECURITY.md](./SECURITY.md).

---

## What's New in `v0.2.0`

- **Exact Min-Cost Max-Flow Settlement**: Assign resource `cost` defaults and per-agent edge `costs` (including negative preferences) to minimize total operational cost while guaranteeing 0 cancellations.
- **Cluster-Wide SPOF Radar (`chorus_sensitivity_map` & `chorus://sensitivity`)**: 2-pass **Forward-Backward Frontier DP** ($O(n \cdot 2^b)$) computes exact tolerable capacity loss and identifies every Single Point of Failure across 250 resources in **~7 ms**.
- **Glob Resource Bundles (`paths: ["src/auth/**"]`)**: Lease entire modules/directories with a zero-dependency, ReDoS-safe glob matcher; `chorus-hook` binds modules atomically and fails closed on overlapping glob scopes.
- **Monotone Attenuated Sub-Lease Delegation (`chorus_delegate_lease`)**: Orchestrator agents can strictly narrow (`C_child ⊆ C_parent`) and delegate leases to child workers in $O(1)$ without re-running the solver.
- **Live Localhost SSE Web Dashboard (`chorus-cli dashboard`)**: Zero-dependency real-time bipartite graph, SPOF heatmap, lease controls, and audit stream hardened against DNS rebinding, CSRF, and DOM XSS.

---

## Why Option-Set Leases Beat Static Partitioning

Consider 2 resources `{A, B}` (capacity 1 each):
- **Agent 1** wants option `optA: [A]` **or** `optB: [B]`
- **Agent 2** wants option `either: [A, B]`

No static disjoint partition (Escrow / Exclusive Lock) can grant Agent 1 both `A` and `B` without starving Agent 2. **CHORUS proves both grants are 100% safe simultaneously**, lets Agent 1 decide later without coordination, and guarantees conflict-free settlement — while **`chorus-hook`** applies the **Online Safe Binding Theorem** (`Safe(U \ {u}, R[cap(r) - 1])`) to block premature binding by Agent 2 before Agent 1 commits!

| Capability | Exclusive Lock / File-Lease MCP | **`chorus-lease-mcp` v0.2.0** |
|---|---|---|
| Grant shape | Single fixed path / lock | **Overlapping Option Sets** + **Glob Module Bundles** |
| Deadlock prevention | Runtime block / retry on collision | **Mathematically proven at admission time** |
| Sub-agent handoff | Release & race to re-lock | **$O(1)$ Attenuated Sub-Lease Delegation (`C_child ⊆ C_parent`)** |
| Settlement optimization | Arbitrary / FCFS | **Exact Min-Cost Max-Flow** (supports negative affinity) |
| Bottleneck / SPOF radar | None | **Forward-Backward Frontier DP (`chorus_sensitivity_map`)** |
| Failure explanation | “Locked by agent X” | **Adversarial counterexample `witness` + unique `safeSubset`** |
| Live observability | Log tailing | **Zero-dep Localhost SSE Visualizer (`chorus-cli dashboard`)** |
| Runtime dependencies | Often external DB/packages | **Zero dependencies** (pure Node.js `>= 20` ESM) |

---

## Architecture & Mathematical Foundations

Deep-dive docs:
- **[`docs/MATHEMATICS.md`](./docs/MATHEMATICS.md)** — Formal proofs of all 5 theorems, Set Cover `co-NP-complete` reduction, Forward-Backward Frontier DP recurrence, and 3-layer DAG Johnson potential Min-Cost Max-Flow.
- **[`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)** — 6-state lease lifecycle diagram, `FileStore` atomic lock protocol, `chorus-hook` glob enforcement, and localhost dashboard security controls.
- **[`CHANGELOG.md`](./CHANGELOG.md)** — Full version history.

```text
  Parallel AI Agents (Claude Code / Codex CLI / Antigravity / Cursor)
         │                                       │
         │ MCP (stdio JSON-RPC 2.0)              │ PreToolUse Hook (stdin JSON)
         ▼                                       ▼
  bin/chorus-lease-mcp.mjs               bin/chorus-hook.mjs (exit 0 / exit 2)
  (14 Tools + 4 Resources)               (Exact Files + Glob Bundles)
         └──────────────┬────────────────────────┘
                        ▼                        ┌───────────────────────────┐
               ChorusLeaseBroker ◄───────────────┤ chorus-cli dashboard      │
         (HMAC Tokens · TTL · Attenuation)       │ (127.0.0.1 Live SSE UI)   │
                        │                        └───────────────────────────┘
          ┌─────────────┴──────────────┐
          ▼                            ▼
  CHORUS Exact Solver Engine      Atomic FileStore
  - Generalized Adversarial Hall  - O_CREAT|O_EXCL lockfile (+NTFS retry)
  - Forward-Backward SPOF DP      - Atomic temp-file rename
  - Min-Cost Max-Flow (Johnson)   - Workspace .chorus/secret.key (0o600)
```

---

## Quick Start

### 1. Run Tests, Benchmarks & Examples

```bash
git clone https://github.com/DCLXAI/chorus-lease-mcp.git
cd chorus-lease-mcp
npm test                                    # 18 suites: 4,100+ oracle checks, 8-proc lock, MCP/Hook/Dashboard E2E
npm run bench                               # S9 250-res / 200-agent (2.66e95 profiles) exact solver & SPOF radar bench
npm run example                             # Multi-agent GPU option-set reservation & self-recovery demo
node examples/glob-bundle-delegation.mjs    # Glob bundles + attenuated delegation + SPOF radar + Min-Cost settle
```

### 2. Launch the Live Localhost Dashboard or Print Client Config

```bash
# Print ready-to-paste client configs
node bin/chorus-cli.mjs config claude
node bin/chorus-cli.mjs config codex

# Initialize & register glob-scoped modules with costs
node bin/chorus-cli.mjs init
node bin/chorus-cli.mjs register "module:auth=1@cost=2@paths=src/auth/**" "module:billing=1@cost=5@paths=src/billing/**"

# Start live SSE visualizer at http://127.0.0.1:4173
node bin/chorus-cli.mjs dashboard --port 4173
```

You can also run the MCP server directly from GitHub via `npx`:

```bash
npx -y github:DCLXAI/chorus-lease-mcp --state .chorus/state.json
```

### 3. Configure with Claude Code (`examples/claude-code-settings.json`)

```json
{
  "mcpServers": {
    "chorus-lease": {
      "command": "npx",
      "args": ["-y", "github:DCLXAI/chorus-lease-mcp", "--state", ".chorus/state.json"]
    }
  },
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Edit|Write|MultiEdit",
        "hooks": [
          {
            "type": "command",
            "command": "npx -y --package=github:DCLXAI/chorus-lease-mcp chorus-hook --state .chorus/state.json --auto-commit"
          }
        ]
      }
    ]
  }
}
```

### 4. Configure with Codex CLI (`examples/codex-config.toml`)

```toml
[mcp_servers.chorus_lease]
command = "npx"
args = ["-y", "github:DCLXAI/chorus-lease-mcp", "--state", ".chorus/state.json"]
```

Pass `--require-tokens` (or `CHORUS_REQUIRE_TOKENS=1`) to both `chorus-lease-mcp` and `chorus-hook` to enforce valid, non-stale HMAC-SHA256 `leaseToken` proofs on every holder mutation.

---

## MCP Tools (14) & Resources (4)

| Tool | Description |
|---|---|
| `chorus_register_resources` | Register managed resources (`file:...`, `module:...`, `gpu:...`) with `capacity`, optional `cost`, `tags`, and glob `paths`. |
| `chorus_reserve_lease` | Atomically reserve an option-set lease (with optional per-edge `costs`); returns signed `leaseToken` or `witness` + `safeSubset`. |
| `chorus_can_admit` | Pure dry-run universal safety check. |
| `chorus_maximize_freedom` | Compute the **unique maximum safe subset** of candidate options for a new agent. |
| `chorus_commit_choice` | Commit an `ISSUED` lease to one option (`ISSUED → CHOSEN`). |
| `chorus_delegate_lease` | Atomically transfer & strictly attenuate (`C_child ⊆ C_parent`, `TTL ≤ parent`) an active lease to a child agent in $O(1)$. |
| `chorus_return_lease` | Explicit return receipt for an uncommitted lease (`ISSUED → RETURNED`). |
| `chorus_revoke_lease` | Reclaim a `RETURNED` or `EXPIRED` lease (never steals active or `DELEGATED` leases). |
| `chorus_complete_lease` | Mark work finished (`CHOSEN`/`BOUND → COMPLETED`) and release capacity. |
| `chorus_renew_lease` | Extend lease TTL and rotate `tokenEpoch` (invalidating stale tokens). |
| `chorus_settle` | Compute exact zero-cancellation assignments; minimizes `totalCost` via exact Min-Cost Max-Flow when `optimizeCost: true`. |
| `chorus_simulate_loss` | Single-resource sensitivity query: exact `slack` & breaking witness if a resource loses `delta` capacity. |
| `chorus_sensitivity_map` | Cluster-wide **SPOF Radar**: computes `maxTolerableLoss`, `safeAfterLoss`, and `criticalSpofs` across ALL resources in 2 DP passes. |
| `chorus_analyze_safety` | Global safety report: exact `slack`, `criticalResources`, active leases, lease counts, and inclusion-minimal core. |

**Read-only MCP Resources**: `chorus://state`, `chorus://analysis`, `chorus://sensitivity`, `chorus://audit`.

---

## Exactness & Performance Highlights

- **Verified against brute-force oracles with 0 mismatches**:
  - 2,500 random instances for exact Generalized Adversarial Hall decision & `maxDeficit`
  - 1,000 random weighted instances (including negative preference costs) for exact `solveMinCostMatching`
  - 600 random instances ($\Delta \in \{1, 2\}$, including 0-capacity resources) for exact `computeSensitivityMap`
- **Reproducible S9 Benchmark (`npm run bench`)** — 250 resources (cap 2), 200 agents × 3 options ($3^{200} \approx 2.66 \times 10^{95}$ choice profiles):
  - `checkSafety()` → **~6.7 ms**
  - `solveMaxDeficit()` → **~4.1 ms**
  - `computeSensitivityMap()` (all 197 SPOFs `R4..R200`) → **~7.4 ms**
  - `solveMinCostMatching()` → **~6.6 ms**

## License

[MIT](./LICENSE)
