# Security Policy

## Supported Versions

`chorus-lease-mcp` is currently in **experimental `v0.1.x` release**. Security fixes are applied to the latest `0.1.x` release on `main`.

## Trust Model & Guarantee Boundaries

> **CHORUS provides mathematically verified option-set admission and resource-binding decisions under its declared resource model. Enforcement depends on the host integration and its trust boundary.**

### What `chorus-lease-mcp` Guarantees
1. **Exact Combinatorial Safety (`∀ future choices → ∃ conflict-free matching`)**: Under the declared integer-capacity unit-demand resource model, no admitted set of active leases can deadlock at settlement.
2. **Online Safe Binding**: Before any agent physically binds to a concrete resource via `authorizeToolAccess` / `chorus-hook`, CHORUS verifies `Safe(U \ {u}, R[cap(r) - 1])` atomically so uncommitted peers' guarantees are never violated.
3. **Token Integrity & Replay Protection (`--require-tokens`)**: When `--require-tokens` (`CHORUS_REQUIRE_TOKENS=1`) is enabled, all holder state transitions (`commit_choice`, `return_lease`, `complete_lease`, `renew_lease`, `chorus-hook`) require a valid, non-expired HMAC-SHA256 `leaseToken` matching the lease's current `tokenEpoch`.
4. **Atomic Persistence**: Concurrent local processes synchronize via `O_CREAT | O_EXCL` lockfiles and atomic temp-file renames.

### Out-of-Scope / Host Trust Boundary Responsibilities
- **Process/Sandbox Isolation**: `chorus-hook` intercepts tool calls configured in the host harness (e.g., Claude Code or Codex hooks). An agent with unrestricted shell access can bypass `PreToolUse` hooks unless the host OS/container sandbox restricts direct writes.
- **Secret Storage**: `.chorus/secret.key` is created locally with `0o600` permissions; keep `.chorus/` out of version control and inaccessible to untrusted agent shells when enforcing `--require-tokens`.
- **In-Flight Work Past TTL**: `chorus-hook` blocks *new* tool invocations after a lease expires (`expiresAt <= now`), but does not forcibly kill already-running external processes.
- **Multi-Resource Atomic Tool Calls**: v0.1 enforces unit-demand leases (at most 1 bound managed resource per agent) and fails closed (`MULTI_RESOURCE_UNSUPPORTED`) when a single tool call targets multiple distinct managed resources.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities. Instead, report privately via GitHub Security Advisories (or directly to the maintainers) with:
- A minimal reproducible test case
- Affected version and OS/Node.js version
- Impact assessment against the trust model above
