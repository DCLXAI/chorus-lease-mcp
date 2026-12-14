import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

import { FileStore } from "../src/store/file-store.mjs";
import { ChorusLeaseBroker } from "../src/broker/lease-broker.mjs";

test("PreToolUse chorus-hook enforces leases, commit-before-write, premature-binding protection, and token verification", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "chorus-hook-"));
  const statePath = join(tmpDir, "state.json");
  const hookBin = resolve("bin/chorus-hook.mjs");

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
