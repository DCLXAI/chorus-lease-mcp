# CHORUS Architecture Guide

This guide documents the runtime architecture, state machine, persistence invariants, hook enforcement pipeline, and localhost dashboard security design of `chorus-lease-mcp` (`v0.2.0`).

---

## 1. System Overview

```text
  ┌─────────────────────────────────────────────────────────────────────┐
  │       Parallel AI Agents (Claude Code / Codex CLI / Cursor)        │
  └───────────────┬───────────────────────────────────┬─────────────────┘
                  │ MCP stdio (JSON-RPC 2.0)          │ PreToolUse Hook (stdin JSON)
                  ▼                                   ▼
      bin/chorus-lease-mcp.mjs               bin/chorus-hook.mjs
      (14 Tools + 4 Resources)               (Exit 0 Allow / Exit 2 Hard Block)
                  │                                   │
                  └──────────────┬────────────────────┘
                                 │          ┌───────────────────────────┐
                                 ▼          │ bin/chorus-cli.mjs        │
                        ChorusLeaseBroker ◄─┤ dashboard (127.0.0.1 SSE) │
                   (HMAC Tokens · TTL · Audit)  bench / config / status │
                                 │          └───────────────────────────┘
                   ┌─────────────┴──────────────┐
                   ▼                            ▼
          src/core/solver.mjs            src/store/file-store.mjs
          - Generalized Hall Solver      - O_CREAT | O_EXCL Lockfile
          - Forward-Backward SPOF DP     - Windows NTFS Retry Guard
          - Min-Cost Max-Flow (Johnson)  - Atomic Temp-File Rename
          - Unique Maximum-Freedom       - 0o600 HMAC Secret Key
```

All components run on **pure Node.js `>= 20` ESM** with **zero external runtime dependencies**.

---

## 2. Capability Lease Lifecycle (6 Core States)

```text
                     reserve_lease()
                           │
                           ▼
                       ┌────────┐   return_lease()    ┌──────────┐  revoke_lease()  ┌─────────┐
                ┌─────►│ ISSUED ├────────────────────►│ RETURNED ├─────────────────►│ REVOKED │
                │      └───┬──┬─┘                     └──────────┘                  └────▲────┘
                │          │  │                                                          │
   delegate_lease()        │  │ commit_choice()            TTL elapsed                   │
   (parent → DELEGATED;    │  ▼                       (ISSUED/CHOSEN/BOUND)              │
    child  → ISSUED/CHOSEN)│ ┌────────┐                    │                             │
                │          │ │ CHOSEN │                    ▼                             │
                │          │ └───┬────┘               ┌─────────┐                        │
                │          │     │                    │ EXPIRED ├────────────────────────┘
                │          │     │ settle() OR        └─────────┘
                │          │     │ Online Safe Binding (chorus-hook)
                │          │     ▼
                │          │ ┌───────┐  complete_lease()  ┌───────────┐
                │          │ │ BOUND ├───────────────────►│ COMPLETED │
                │          │ └───────┘                    └───────────┘
                │          │
                │          └───► ┌───────────┐ (terminal for parent;
                └────────────────┤ DELEGATED │  cannot commit/revoke/bind)
                                 └───────────┘
```

### Key State Machine Invariants
1. **No Unilateral Theft of Active Leases**: `revokeLease` strictly forbids revoking `ISSUED`, `CHOSEN`, `BOUND`, or `DELEGATED` leases. Uncommitted leases must either be explicitly returned (`returnLease`) or reach TTL expiration (`EXPIRED`).
2. **Atomic Attenuation on Delegation**: `delegateLease` validates `C_child ⊆ C_parent` and `expiresAt_child <= expiresAt_parent`, transitions the parent to terminal `DELEGATED`, and mints a fresh child lease with `delegatedFrom: parentLeaseId` and an immutable `maxExpiresAt` temporal ceiling enforced across `renewLease` and subsequent delegations. Once `DELEGATED`, the parent cannot commit, renew, return, revoke, or bind resources.
3. **Token Epoch Rotation**: `renewLease` increments `tokenEpoch` and mints a new HMAC-SHA256 `cl1.<payload>.<sig>` token. Any pre-renewal token is immediately rejected with `Stale leaseToken`.

---

## 3. Atomic Persistence (`src/store/file-store.mjs`)

Multiple independent agent processes (MCP server, parallel `chorus-hook` invocations, CLI commands, dashboard) share a single workspace state file (default `.chorus/state.json`).

- **Cross-Process Mutual Exclusion**: `FileStore.transact()` acquires `<statePath>.lock` using `openSync(lockPath, "wx")` (`O_CREAT | O_EXCL`).
- **Windows NTFS `STATUS_DELETE_PENDING` Resilience**: On Windows, immediately recreating a freshly unlinked lockfile under heavy multi-process contention can momentarily surface `EPERM`, `EACCES`, or `EBUSY`. `FileStore` treats these alongside `EEXIST` as retryable until `lockTimeoutMs`, while reclaiming stale locks older than `staleLockMs`.
- **Crash-Safe Atomic Writes**: Mutations serialize to `<statePath>.<pid>.<nonce>.tmp`, flush, and atomically replace `<statePath>` via `renameSync`.
- **HMAC Key Storage**: `.chorus/secret.key` (32 random bytes, `0o600`) is lazily created under the same exclusive guard on first initialization.

---

## 4. `PreToolUse` Hook & Glob Bundle Enforcement (`bin/chorus-hook.mjs`)

When an AI harness invokes an edit/write tool, `chorus-hook` executes synchronously:

1. **Input Extraction & Canonicalization**: Extracts target file paths (or explicit `resourceId` / `resourceIds`) from stdin JSON, resolves workspace-relative POSIX paths (rejecting parent traversal escapes when comparing against workspace-scoped resources), and handles Windows case-insensitive paths consistently.
2. **Atomic TOCTOU-Free Resolution & Online Safe Binding (`authorizeHookTargets`)**: Inside a **single `FileStore.transact()` lock**, `chorus-hook` resolves every target file path (including `MultiEdit` / `edits` / `files` arrays) against exact `file:<relPath>` resources AND registered `paths` glob bundles (rejecting out-of-workspace absolute paths and `..` traversals), fails closed (`MULTI_RESOURCE_UNSUPPORTED`) whenever a tool call spans multiple distinct managed resources or overlapping glob bundles, verifies token authenticity, and checks the **Online Safe Binding Theorem** (`Safe(U \ {u}, R[cap(r)-1])`).
   - **Exit `0`**: Authorized (agent is now `BOUND` to the resource/module bundle).
   - **Exit `2`**: Hard block with structured JSON reason on stderr (`NO_ACTIVE_LEASE`, `LEASE_EXPIRED`, `INVALID_TOKEN`, `COMMIT_REQUIRED`, `PREMATURE_BINDING_CONFLICT`, `BOUND_TO_OTHER_RESOURCE`, `MULTI_RESOURCE_UNSUPPORTED`, `UNMANAGED_STRICT`).

---

## 5. Localhost Live SSE Dashboard (`src/dashboard/server.mjs`)

Launched via `chorus-cli dashboard --port 4173 --state .chorus/state.json`:

- **Atomic Coherent Snapshots & Debounced Live Push**: Serves an inline zero-dependency HTML/SVG visualizer at `GET /`, atomic coherent snapshots (`stateVersion`, `evaluatedAt`, `analysis`, `sensitivity`, `audit` computed in one lock transaction) at `GET /api/state`, and debounced Server-Sent Events at `GET /api/events` triggered by dashboard mutations and `fs.watch` updates on `.chorus/state.json`.
- **Localhost Hardening**:
  - Binds exclusively to `127.0.0.1` by default.
  - Enforces strict localhost `Host` header validation (DNS rebinding protection), blocks cross-origin `POST` requests via `Origin` and `Sec-Fetch-Site: cross-site` verification (`403`), and requires `Content-Type: application/json` on `POST /api/*` (`415`) so HTML `<form>` / `no-cors` CSRF is impossible.
  - Enforces a `64 KB` JSON request body cap (`413 Payload Too Large`).
  - Sets `Content-Security-Policy` and `X-Content-Type-Options: nosniff`, and uses `data-*` event delegation instead of inline `onclick` string interpolation to prevent DOM XSS.
