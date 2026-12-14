# Changelog

All notable changes to `chorus-lease-mcp` are documented in this file.

## [0.2.1] - 2026-12-14

### Fixed & Improved
- **Global `PreToolUse` Hook Fast-Path**: When `--strict` is not enabled and `.chorus/state.json` does not exist in the current workspace, `chorus-hook` now exits `0` immediately without creating an empty `.chorus/` directory in unrelated repos.
- **npm Registry Config Defaults**: Updated `chorus-cli config <claude|codex|mcp>` to target the published `chorus-lease-mcp` npm package directly.

## [0.2.0] - 2026-12-14

### Added
- **Exact Min-Cost Max-Flow Settlement (`solveMinCostMatching`)**:
  - Supports per-resource default `cost` (`chorus_register_resources`) and per-agent per-resource edge `costs` overrides (`chorus_reserve_lease`), including negative preference bonuses.
  - Uses $O(V + E)$ 3-layer DAG initial Johnson potentials + Binary-Heap Dijkstra Successive Shortest Augmenting Path to guarantee minimum total cost with zero cancellations (`optimizeCost: true` by default in `chorus_settle`).
- **Cluster-Wide SPOF Radar (`computeSensitivityMap` / `chorus_sensitivity_map` / `chorus://sensitivity`)**:
  - Exact 2-pass **Forward-Backward Frontier DP** ($O(n \cdot 2^b)$ for low-bandwidth components, with exact forced-inclusion fallback for high-width graphs) computing $D_r^+$, `maxTolerableLoss`, `safeAfterLoss`, `slackAfterLoss`, and `criticalSpofs` across all resources in a single call.
  - Computes all 197 SPOFs on the 250-resource S9 benchmark in ~7 ms (~50x–130x faster than repeated per-resource queries).
- **Glob Resource Bundles (`src/broker/glob.mjs`)**:
  - Register directory/module-scoped leases using `paths` globs (e.g., `module:auth` with `paths: ["src/auth/**"]`).
  - Zero-dependency, ReDoS-safe glob matcher supporting `*`, `**`, `?`, POSIX normalization, and Windows case-insensitivity.
  - `chorus-hook` resolves edits through glob bundles atomically and fails closed (`MULTI_RESOURCE_UNSUPPORTED`) if a file matches multiple overlapping bundles.
- **Monotone Attenuated Sub-Lease Delegation (`delegateLease` / `chorus_delegate_lease`)**:
  - Transfers an active `ISSUED` or `CHOSEN` lease from a parent orchestrator agent to a child worker with strict option subsetting (`C_child ⊆ C_parent`) and capped TTL (`expiresAt_child <= expiresAt_parent`), preserving CHORUS safety in $O(1)$ without re-running the solver.
  - Transitions parent to terminal `DELEGATED` status and mints a fresh HMAC token containing `delegatedFrom`.
- **Zero-Dependency Localhost Live SSE Web Dashboard (`src/dashboard/server.mjs`, `chorus-cli dashboard`)**:
  - Real-time SVG Agent ↔ Resource bipartite graph, SPOF heatmap cards, lease commitment/settlement controls, and live audit stream over Server-Sent Events + `fs.watch`.
  - Hardened with localhost `Host` validation, cross-origin `POST` (`Origin`) CSRF blocking, `64 KB` payload cap (`413`), CSP, `nosniff`, and XSS-safe event delegation.
- **Upgraded Operator CLI (`bin/chorus-cli.mjs`)**:
  - Added `sensitivity`, `dashboard`, `config <claude|codex|mcp>`, `bench`, and `@cost=` / `@paths=` syntax on `register`.
- **Documentation & Examples**:
  - Added [`docs/MATHEMATICS.md`](./docs/MATHEMATICS.md), [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md), and [`examples/glob-bundle-delegation.mjs`](./examples/glob-bundle-delegation.mjs).

### Fixed & Hardened (GPT-6.3 Astra Red-Team Audit)
- **Unified Forward-Backward Frontier DP Combine (`P0-1`)**: Replaced the odd-frontier combine with the exact transition recurrence `max_{a odd} (F_{j-1}[a>>1] + G_j[a] + B_j[a & (k-1)])`, eliminating `b === 0` edge-case divergence.
- **Exact Numeric Cost Contract (`P0-2`)**: Enforced `|cost| <= MAX_COST_MAGNITUDE (1e9)` across solver and broker, preventing IEEE-754 reduced-cost overflow (`MAX_VALUE - (-MAX_VALUE) = Infinity`) and fixing unused-resource initial Johnson potential ordering.
- **Exact Combined Bound + Unbound Loss Deficit (`P1-1`)**: Unified `sensitivityMap()` and `simulateResourceLoss()` around `D'(r, delta) = max(D*, D_r^+ + min(delta, totalCapacity))` plus explicit `boundShortfall`.
- **Strict Monotone Temporal Attenuation (`P1-3`)**: Added immutable `maxExpiresAt` ceiling on delegated leases enforced transitively across `renewLease()` and grandchild delegations.
- **TOCTOU-Free Hook Resolution & Multi-File Support**: Consolidated glob matching and Online Safe Binding inside one atomic `authorizeHookTargets()` lock transaction, blocked out-of-workspace absolute/`..` glob matches, and added `edits`/`files`/`paths` extraction.
- **Dashboard Coherence & Defense-in-Depth (`P2-1`)**: Added atomic `getDashboardSnapshot()`, 25ms `fs.watch` debounce, `Sec-Fetch-Site: cross-site` blocking (`403`), and `Content-Type: application/json` enforcement on `POST` (`415`).
- Guarded `commitChoice` and `revokeLease` against operating on terminal `DELEGATED` parent leases.

## [0.1.0] - 2026-12-14

### Added
- Initial experimental release of `chorus-lease-mcp`:
  - Zero-dependency CHORUS v2.0 exact option-set admission solver (Generalized Adversarial Hall Theorem, RCM + Bounded-Frontier DP, Dinic Max-Flow, `BigInt` >64-resource bitmasks, `minimizeCore`, `maximizeFreedom`).
  - `ChorusLeaseBroker` with 5-state lease lifecycle, HMAC-SHA256 tokens (`tokenEpoch` rotation, `--require-tokens`), TTL expiration, and `FileStore` atomic cross-process locking (including Windows NTFS `EPERM`/`EBUSY` retry handling).
  - MCP stdio JSON-RPC 2.0 server (`12` tools, `3` resources) and `PreToolUse` hard hook (`chorus-hook`) enforcing the Online Safe Binding Theorem.
  - Full test suite across solver brute-force oracles (2,500 random + S9 250-res), 8-process concurrency, MCP E2E, and Hook E2E, passing 6/6 GitHub Actions CI jobs (`ubuntu-latest` + `windows-latest` × Node 20, 22, 24).
