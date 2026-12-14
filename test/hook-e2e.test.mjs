import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

import { FileStore } from "../src/store/file-store.mjs";
import { ChorusLeaseBroker } from "../src/broker/lease-broker.mjs";

test("PreToolUse chorus-hook enforces leases, commit-before-write, premature-binding protection, and token verification", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "chorus-hook-"));
  const statePath = join(tmpDir, "state.json");
  const hookBin = fileURLToPath(new URL("../bin/chorus-hook.mjs", import.meta.url));

  function runHook(args, stdinObj) {
    return spawnSync(process.execPath, [hookBin, "--state", statePath, "--cwd", tmpDir, ...args], {
      input: JSON.stringify(stdinObj),
      encoding: "utf8",
    });
  }

  try {
    const store = new FileStore(statePath);
    const broker = new ChorusLeaseBroker({ store });
    broker.registerResources(["file:src/a.js", "file:src/b.js"]);

    // 1. Unmanaged file allowed in default mode, blocked in --strict mode
    const unmOk = runHook(["--agent", "rogue"], { tool_name: "Edit", tool_input: { file_path: "README.md" } });
    assert.equal(unmOk.status, 0);
    const unmStrict = runHook(["--agent", "rogue", "--strict"], { tool_name: "Edit", tool_input: { file_path: "README.md" } });
    assert.equal(unmStrict.status, 2);
    assert.equal(JSON.parse(unmStrict.stderr).code, "UNMANAGED_STRICT");

    // 2. Unleased agent attempting managed file -> HARD BLOCK (exit 2)
    const noLease = runHook(["--agent", "rogue"], { tool_name: "Edit", tool_input: { file_path: "src/a.js" } });
    assert.equal(noLease.status, 2);
    assert.equal(JSON.parse(noLease.stderr).code, "NO_ACTIVE_LEASE");

    // 3. Grant Alice {a}|{b} and Bob {a,b}
    const aliceLease = broker.reserveLease("alice", [
      { name: "optA", resources: ["file:src/a.js"] },
      { name: "optB", resources: ["file:src/b.js"] },
    ]);
    broker.reserveLease("bob", [
      { name: "either", resources: ["file:src/a.js", "file:src/b.js"] },
    ]);

    // 4. Uncommitted Alice without --auto-commit -> BLOCK (COMMIT_REQUIRED)
    const needCommit = runHook(["--agent", "alice"], { tool_name: "Edit", tool_input: { file_path: "src/a.js" } });
    assert.equal(needCommit.status, 2);
    assert.equal(JSON.parse(needCommit.stderr).code, "COMMIT_REQUIRED");

    // 5. Bob trying src/a.js before Alice commits -> BLOCK (PREMATURE_BINDING_CONFLICT!)
    const bobPremature = runHook(["--agent", "bob", "--auto-commit"], { tool_name: "Edit", tool_input: { file_path: "src/a.js" } });
    assert.equal(bobPremature.status, 2);
    assert.equal(JSON.parse(bobPremature.stderr).code, "PREMATURE_BINDING_CONFLICT");

    // 6. Tampered token rejected -> BLOCK (INVALID_TOKEN)
    const badTok = runHook(["--agent", "alice", "--token", aliceLease.leaseToken + "X", "--auto-commit"], {
      tool_name: "Edit",
      tool_input: { file_path: "src/a.js" },
    });
    assert.equal(badTok.status, 2);
    assert.equal(JSON.parse(badTok.stderr).code, "INVALID_TOKEN");

    // 7. Alice with valid token + --auto-commit on unambiguous optA -> ALLOW (exit 0) and ONLINE_BOUND!
    const aliceOk = runHook(["--agent", "alice", "--token", aliceLease.leaseToken, "--auto-commit"], {
      tool_name: "Edit",
      tool_input: { file_path: "src/a.js" },
    });
    assert.equal(aliceOk.status, 0);

    // 8. Bound Alice trying src/b.js -> BLOCK (BOUND_TO_OTHER_RESOURCE)
    const aliceCross = runHook(["--agent", "alice"], { tool_name: "Edit", tool_input: { file_path: "src/b.js" } });
    assert.equal(aliceCross.status, 2);
    assert.equal(JSON.parse(aliceCross.stderr).code, "BOUND_TO_OTHER_RESOURCE");

    // 9. Now Bob on src/b.js -> ALLOW (exit 0)!
    const bobOk = runHook(["--agent", "bob", "--auto-commit"], { tool_name: "Edit", tool_input: { file_path: "src/b.js" } });
    assert.equal(bobOk.status, 0);

    // 10. Multi-resource single tool call rejected atomically up front (P0-3)
    const multiBad = runHook(["--agent", "bob"], { tool_name: "Batch", tool_input: { resourceIds: ["file:src/a.js", "file:src/b.js"] } });
    assert.equal(multiBad.status, 2);
    assert.equal(JSON.parse(multiBad.stderr).code, "MULTI_RESOURCE_UNSUPPORTED");

    // 11. Windows case-insensitive path canonicalization matches registered file:src/a.js
    if (process.platform === "win32") {
      const caseCheck = runHook(["--agent", "rogue"], { tool_name: "Edit", tool_input: { file_path: "SRC\\A.JS" } });
      assert.equal(caseCheck.status, 2);
      assert.equal(JSON.parse(caseCheck.stderr).code, "NO_ACTIVE_LEASE");
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PreToolUse chorus-hook enforces glob module bundles and fails closed on overlapping glob scopes", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "chorus-glob-hook-"));
  const statePath = join(tmpDir, "state.json");
  const hookBin = fileURLToPath(new URL("../bin/chorus-hook.mjs", import.meta.url));

  function runHook(args, stdinObj) {
    return spawnSync(process.execPath, [hookBin, "--state", statePath, "--cwd", tmpDir, ...args], {
      input: JSON.stringify(stdinObj),
      encoding: "utf8",
    });
  }

  try {
    const store = new FileStore(statePath);
    const broker = new ChorusLeaseBroker({ store });
    broker.registerResources([
      { id: "module:auth", capacity: 1, paths: ["src/auth/**"] },
      { id: "module:billing", capacity: 1, paths: ["src/billing/**"] },
      { id: "module:shared-overlap", capacity: 1, paths: ["src/auth/shared/**"] },
    ]);

    broker.reserveLease("auth-bot", [
      { name: "auth", resources: ["module:auth"] },
      { name: "billing", resources: ["module:billing"] },
    ]);

    // 1. Rogue agent editing file inside src/auth/** -> blocked!
    const rogue = runHook(["--agent", "rogue"], { tool_name: "Edit", tool_input: { file_path: "src/auth/jwt.ts" } });
    assert.equal(rogue.status, 2);
    assert.equal(JSON.parse(rogue.stderr).code, "NO_ACTIVE_LEASE");

    // 2. auth-bot auto-commits & binds to module:auth via src/auth/jwt.ts -> ALLOWED!
    const ok1 = runHook(["--agent", "auth-bot", "--auto-commit"], { tool_name: "Edit", tool_input: { file_path: "src/auth/jwt.ts" } });
    assert.equal(ok1.status, 0);

    // 3. auth-bot editing a second file in the same bound module:auth bundle -> ALLOWED!
    const ok2 = runHook(["--agent", "auth-bot"], { tool_name: "Edit", tool_input: { file_path: "src/auth/session/cookie.ts" } });
    assert.equal(ok2.status, 0);

    // 4. auth-bot trying to edit src/billing/invoice.ts -> BLOCKED (bound to module:auth)!
    const cross = runHook(["--agent", "auth-bot"], { tool_name: "Edit", tool_input: { file_path: "src/billing/invoice.ts" } });
    assert.equal(cross.status, 2);
    assert.equal(JSON.parse(cross.stderr).code, "BOUND_TO_OTHER_RESOURCE");

    // 5. File matching BOTH module:auth and module:shared-overlap -> FAIL CLOSED (MULTI_RESOURCE_UNSUPPORTED)!
    const overlap = runHook(["--agent", "auth-bot"], { tool_name: "Edit", tool_input: { file_path: "src/auth/shared/types.ts" } });
    assert.equal(overlap.status, 2);
    assert.equal(JSON.parse(overlap.stderr).code, "MULTI_RESOURCE_UNSUPPORTED");

    // 6. Multi-file edits array crossing module:auth + module:billing -> FAIL CLOSED (MULTI_RESOURCE_UNSUPPORTED)!
    const multiEdits = runHook(["--agent", "auth-bot"], {
      tool_name: "MultiEdit",
      tool_input: {
        edits: [
          { file_path: "src/auth/jwt.ts" },
          { file_path: "src/billing/invoice.ts" },
        ],
      },
    });
    assert.equal(multiEdits.status, 2);
    assert.equal(JSON.parse(multiEdits.stderr).code, "MULTI_RESOURCE_UNSUPPORTED");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PreToolUse chorus-hook global fast-path exits 0 without creating .chorus/ in unmanaged repos (unless --strict)", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "chorus-uninit-"));
  const stateDir = join(tmpDir, ".chorus");
  const statePath = join(stateDir, "state.json");
  const hookBin = fileURLToPath(new URL("../bin/chorus-hook.mjs", import.meta.url));
  try {
    const ok = spawnSync(process.execPath, [hookBin, "--state", statePath, "--cwd", tmpDir, "--agent", "a1"], {
      input: JSON.stringify({ tool_name: "Edit", tool_input: { file_path: "index.js" } }),
      encoding: "utf8",
    });
    assert.equal(ok.status, 0);
    assert.equal(existsSync(stateDir), false, "Non-strict hook must not litter .chorus/ in unmanaged repos");

    const blocked = spawnSync(process.execPath, [hookBin, "--state", statePath, "--cwd", tmpDir, "--agent", "a1", "--strict"], {
      input: JSON.stringify({ tool_name: "Edit", tool_input: { file_path: "index.js" } }),
      encoding: "utf8",
    });
    assert.equal(blocked.status, 2);
    assert.equal(JSON.parse(blocked.stderr).code, "UNMANAGED_STRICT");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
