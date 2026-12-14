# Security Policy

## Supported Versions

`chorus-lease-mcp` is currently in **`v0.2.x` release**. Security fixes are applied to the latest `0.2.x` release on `main`.

## Trust Model & Guarantee Boundaries

> **CHORUS provides mathematically verified option-set admission and resource-binding decisions under its declared resource model. Enforcement depends on the host integration and its trust boundary.**

### What `chorus-lease-mcp` Guarantees
1. **Exact Combinatorial Safety (`∀ future choices → ∃ conflict-free matching`)**: Under the declared integer-capacity unit-demand resource model, no admitted set of active leases can deadlock at settlement.
2. **Online Safe Binding**: Before any agent physically binds to a concrete resource (or glob module bundle) via `authorizeToolAccess` / `chorus-hook`, CHORUS verifies `Safe(U \ {u}, R[cap(r) - 1])` atomically so uncommitted peers' guarantees are never violated.
3. **Monotone Capability & Temporal Attenuation**: `delegateLease` enforces `C_child ⊆ C_parent` and an immutable temporal ceiling `maxExpiresAt <= parent.expiresAt` enforced across both `renewLease` and transitive sub-delegations, transitions the parent lease to terminal `DELEGATED`, and mints an independent child token carrying `delegatedFrom`.
4. **Token Integrity & Replay Protection (`--require-tokens`)**: When `--require-tokens` (`CHORUS_REQUIRE_TOKENS=1`) is enabled, all holder state transitions (`commit_choice`, `delegate_lease`, `return_lease`, `complete_lease`, `renew_lease`, `chorus-hook`) require a valid, non-expired HMAC-SHA256 `leaseToken` matching the lease's current `tokenEpoch`.
5. **ReDoS-Safe Glob Matching & Atomic Fail-Closed Scope Resolution**: `src/broker/glob.mjs` uses a bounded two-pointer/DP matcher (zero regex backtracking) and blocks workspace-relative globs from matching out-of-workspace absolute paths or `..` traversals. `chorus-hook` resolves glob bundles and Online Safe Binding inside one atomic lock transaction (`authorizeHookTargets`), failing closed with `MULTI_RESOURCE_UNSUPPORTED` on overlapping scopes or multi-file edits.
6. **Atomic Persistence**: Concurrent local processes synchronize via `O_CREAT | O_EXCL` lockfiles (with Windows NTFS transient-retry protection) and atomic temp-file renames.
7. **Localhost Dashboard Hardening**: `chorus-cli dashboard` binds exclusively to `127.0.0.1` by default, rejects non-localhost `Host` headers (DNS rebinding guard), rejects cross-origin `POST` requests (`Origin` and `Sec-Fetch-Site: cross-site` CSRF guards), requires `Content-Type: application/json` on `POST` (`415`), caps JSON payloads at `64 KB` (`413`), sets `Content-Security-Policy` and `X-Content-Type-Options: nosniff`, and uses `data-*` event delegation instead of inline `onclick` interpolation.

### Out-of-Scope / Host Trust Boundary Responsibilities
- **Process/Sandbox Isolation**: `chorus-hook` intercepts tool calls configured in the host harness (e.g., Claude Code or Codex hooks). An agent with unrestricted shell access can bypass `PreToolUse` hooks unless the host OS/container sandbox restricts direct writes.
- **Secret Storage**: `.chorus/secret.key` is created locally with `0o600` permissions; keep `.chorus/` out of version control and inaccessible to untrusted agent shells when enforcing `--require-tokens`.
- **Localhost Dashboard Exposure**: The dashboard is intended strictly for local operator inspection (`127.0.0.1`) and has no multi-user authentication layer; do not reverse-proxy or expose it to untrusted networks.
- **In-Flight Work Past TTL**: `chorus-hook` blocks *new* tool invocations after a lease expires (`expiresAt <= now`), but does not forcibly kill already-running external processes.
- **Multi-Resource Atomic Tool Calls**: `v0.2` enforces unit-demand leases (at most 1 bound managed resource or module bundle per agent) and fails closed (`MULTI_RESOURCE_UNSUPPORTED`) when a single tool call targets multiple distinct managed resources.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities. Instead, report privately via GitHub Security Advisories (or directly to the maintainers) with:
- A minimal reproducible test case
- Affected version and OS/Node.js version
- Impact assessment against the trust model above
