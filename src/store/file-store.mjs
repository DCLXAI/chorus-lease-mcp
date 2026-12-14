// Cross-process atomic state store (FileStore with O_CREAT|O_EXCL lockfile + MemoryStore)
import {
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { generateSecretHex, loadOrCreateSecret } from "../broker/token.mjs";

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, Math.max(1, ms));
}

export function createEmptyState() {
  return {
    schemaVersion: 1,
    stateVersion: 0,
    resources: [], // [{ id, capacity, initialCapacity, tags }]
    leases: [],    // [{ leaseId, agentId, options, status, chosenOption, boundResource, issuedAt, expiresAt, updatedAt }]
    audit: [],     // bounded ring of recent audit events
  };
}

export class MemoryStore {
  #state = createEmptyState();
  #secretHex = generateSecretHex();

  getSecretHex() {
    return this.#secretHex;
  }

  read() {
    return structuredClone(this.#state);
  }

  transact(mutator) {
    const draft = structuredClone(this.#state);
    const result = mutator(draft);
    if (result && result.commit) {
      draft.stateVersion += 1;
      this.#state = structuredClone(draft);
    }
    return result ? result.value : undefined;
  }
}

export class FileStore {
  #statePath;
  #lockPath;
  #secretPath;
  #lockTimeoutMs;
  #staleLockMs;

  constructor(statePath, { lockTimeoutMs = 5000, staleLockMs = 15000 } = {}) {
    this.#statePath = statePath;
    this.#lockPath = `${statePath}.lock`;
    this.#secretPath = join(dirname(statePath), "secret.key");
    this.#lockTimeoutMs = lockTimeoutMs;
    this.#staleLockMs = staleLockMs;
    mkdirSync(dirname(this.#statePath), { recursive: true });
  }

  getStatePath() {
    return this.#statePath;
  }

  getSecretHex() {
    return loadOrCreateSecret(this.#secretPath);
  }

  #acquireLock() {
    const deadline = Date.now() + this.#lockTimeoutMs;
    let backoff = 5;

    while (true) {
      try {
        const fd = openSync(this.#lockPath, "wx", 0o600);
        writeFileSync(fd, `${process.pid}:${Date.now()}\n`);
        closeSync(fd);
        return;
      } catch (err) {
        // On Windows NTFS, opening a lockfile during DELETE_PENDING returns EPERM/EACCES/EBUSY transiently.
        const retryable = err && (
          err.code === "EEXIST" ||
          err.code === "EPERM" ||
          err.code === "EACCES" ||
          err.code === "EBUSY"
        );
        if (!retryable) throw err;
        // Check stale lock recovery
        try {
          const st = statSync(this.#lockPath);
          if (Date.now() - st.mtimeMs > this.#staleLockMs) {
            try { unlinkSync(this.#lockPath); } catch {}
            continue;
          }
        } catch {}
        if (Date.now() >= deadline) {
          throw new Error(`Timed out acquiring CHORUS state lock at ${this.#lockPath} (last error: ${err.code})`);
        }
        sleepSync(backoff);
        backoff = Math.min(50, backoff + 5);
      }
    }
  }

  #releaseLock() {
    try {
      unlinkSync(this.#lockPath);
    } catch {}
  }

  #readUnlocked() {
    if (!existsSync(this.#statePath)) return createEmptyState();
    const raw = readFileSync(this.#statePath, "utf8");
    if (!raw.trim()) return createEmptyState();
    return JSON.parse(raw);
  }

  #writeAtomicUnlocked(state) {
    const tmpPath = `${this.#statePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    const payload = JSON.stringify(state, null, 2) + "\n";
    writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });

    // Windows NTFS renameSync can occasionally return EPERM/EBUSY transiently under concurrent readers
    let lastErr = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        renameSync(tmpPath, this.#statePath);
        return;
      } catch (err) {
        lastErr = err;
        if (err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES")) {
          sleepSync(10 * (attempt + 1));
          continue;
        }
        break;
      }
    }
    try { unlinkSync(tmpPath); } catch {}
    throw lastErr;
  }

  read() {
    this.#acquireLock();
    try {
      return this.#readUnlocked();
    } finally {
      this.#releaseLock();
    }
  }

  transact(mutator) {
    this.#acquireLock();
    try {
      const state = this.#readUnlocked();
      const result = mutator(state);
      if (result && result.commit) {
        state.stateVersion += 1;
        this.#writeAtomicUnlocked(state);
      }
      return result ? result.value : undefined;
    } finally {
      this.#releaseLock();
    }
  }
}
