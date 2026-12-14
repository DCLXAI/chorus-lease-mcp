# Contributing to `chorus-lease-mcp`

Thank you for your interest in contributing to **CHORUS**!

## Core Engineering Principles

1. **Zero external runtime dependencies**: Keep the core solver, broker, MCP server, and `PreToolUse` hook pure Node.js (`>= 20.0.0`, ESM).
2. **Mathematical soundness comes first**: Any change to `src/core/solver.mjs` MUST pass the exact brute-force oracle verification (`npm run test:solver`) with **0 mismatches** and preserve both soundness and completeness.
3. **Never weaken safety invariants**:
   - No premature binding (`Online Safe Binding Theorem`: `Safe(U \ {u}, R[cap(r) - 1])`).
   - No unilateral revocation of active offline leases before explicit return or TTL expiry.
   - Strict atomicity on rejected operations (state must remain bit-for-bit identical on rejection).
4. **Cross-platform parity**: All tests, path normalizers, and atomic file locks must pass on both Linux/macOS and Windows.

## Development Workflow

```bash
git clone <repo-url>
cd chorus-lease-mcp
npm test
npm run example
```

## Submitting Pull Requests

- Include a concrete regression test demonstrating any bug fix or security hardening.
- For performance optimizations in `src/core/solver.mjs`, include before/after benchmark numbers on reproducible seeds and prove oracle equivalence.
