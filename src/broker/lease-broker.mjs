// CHORUS Option-Set Capability Lease Broker
// Enforces universal safety (∀ future choices → ∃ matching), HMAC-signed capability tokens,
// formal lease lifecycle (ISSUED -> CHOSEN -> BOUND -> COMPLETED / ISSUED -> RETURNED -> REVOKED / EXPIRED),
// online premature-binding protection (Theorem: bind u->r iff Safe(U\{u}, R[cap(r)-1])),
// TTL expiration, sensitivity analysis, inclusion-minimal conflict cores, and PreToolUse authorization.

import { randomUUID } from "node:crypto";
import {
  checkSafety,
  solveMaxDeficit,
  minimizeCore,
  solveMatching,
} from "../core/solver.mjs";
import { MemoryStore } from "../store/file-store.mjs";
import { mintLeaseToken, verifyLeaseToken } from "./token.mjs";

const ACTIVE_STATUSES = new Set(["ISSUED", "CHOSEN", "BOUND"]);
const MAX_AUDIT_ENTRIES = 200;

function assertNonEmptyString(val, label) {
  if (typeof val !== "string" || val.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function appendAudit(state, event, now) {
  state.audit.push({ at: now, ...event });
  if (state.audit.length > MAX_AUDIT_ENTRIES) {
    state.audit.splice(0, state.audit.length - MAX_AUDIT_ENTRIES);
  }
}

export class ChorusLeaseBroker {
  #store;
  #defaultTtlMs;
  #maxTtlMs;
  #clock;
  #requireTokens;

  constructor({
    store = new MemoryStore(),
    defaultTtlMs = 10 * 60 * 1000,
    maxTtlMs = 24 * 60 * 60 * 1000,
    clock = () => Date.now(),
    requireTokens = false,
  } = {}) {
    this.#store = store;
    this.#defaultTtlMs = defaultTtlMs;
    this.#maxTtlMs = maxTtlMs;
    this.#clock = clock;
    this.#requireTokens = Boolean(requireTokens);
  }

  #now() {
    return this.#clock();
  }

  #validateTtl(ttlMs) {
    const val = ttlMs === undefined ? this.#defaultTtlMs : ttlMs;
    if (!Number.isSafeInteger(val) || val < 1000 || val > this.#maxTtlMs) {
      throw new RangeError(`ttlMs must be a safe integer between 1000 and ${this.#maxTtlMs}`);
    }
    return val;
  }

  // Expire any active leases whose expiresAt <= now. Returns count expired.
  #sweepExpired(state, now) {
    let expired = 0;
    for (const l of state.leases) {
      if (ACTIVE_STATUSES.has(l.status) && l.expiresAt <= now) {
        l.status = "EXPIRED";
        l.updatedAt = now;
        expired++;
        appendAudit(state, {
          type: "LEASE_EXPIRED",
          leaseId: l.leaseId,
          agentId: l.agentId,
          boundResource: l.boundResource,
        }, now);
      }
    }
    return expired;
  }

  // Build effective (resources, grants) for CHORUS safety check:
  // BOUND leases have already consumed 1 unit of their boundResource;
  // ISSUED and CHOSEN leases participate in universal safety on remaining capacities!
  #buildEffectiveModel(state, {
    extraGrant = null,
    excludeLeaseId = null,
    resourceDelta = null, // { id, delta } where delta can be negative (loss/bind) or positive
  } = {}) {
    const capMap = new Map();
    for (const r of state.resources) {
      capMap.set(r.id, r.capacity);
    }

    // Subtract bound leases first
    for (const l of state.leases) {
      if (l.leaseId === excludeLeaseId) continue;
      if (l.status === "BOUND" && l.boundResource !== null) {
        capMap.set(l.boundResource, capMap.get(l.boundResource) - 1);
      }
    }

    if (resourceDelta) {
      const cur = capMap.get(resourceDelta.id);
      if (cur === undefined) throw new Error(`Unknown resource id: ${resourceDelta.id}`);
      const next = cur + resourceDelta.delta;
      if (next < 0) {
        return { impossibleCapacity: true, resourceId: resourceDelta.id, remaining: cur };
      }
      capMap.set(resourceDelta.id, next);
    }

    const resources = [];
    for (const r of state.resources) {
      resources.push({ id: r.id, capacity: capMap.get(r.id) });
    }

    const grants = [];
    for (const l of state.leases) {
      if (l.leaseId === excludeLeaseId) continue;
      if (l.status === "ISSUED") {
        grants.push({
          userId: l.agentId,
          options: l.options.map((o) => ({ name: o.name, resources: o.resources.slice() })),
        });
      } else if (l.status === "CHOSEN") {
        const opt = l.options.find((o) => o.name === l.chosenOption);
        grants.push({
          userId: l.agentId,
          options: [{ name: opt.name, resources: opt.resources.slice() }],
        });
      }
    }

    if (extraGrant) {
      grants.push({
        userId: extraGrant.agentId,
        options: extraGrant.options.map((o) => ({ name: o.name, resources: o.resources.slice() })),
      });
    }

    return { impossibleCapacity: false, resources, grants };
  }

  #normalizeOptions(state, agentId, options) {
    assertNonEmptyString(agentId, "agentId");
    if (!Array.isArray(options) || options.length === 0) {
      throw new Error(`options for ${agentId} must be a non-empty array`);
    }
    const resSetAll = new Set(state.resources.map((r) => r.id));
    const optNames = new Set();
    const norm = [];
    for (const o of options) {
      if (!o || typeof o !== "object") throw new TypeError("option must be an object");
      const name = o.name !== undefined ? o.name : o.option;
      assertNonEmptyString(name, "option name");
      if (optNames.has(name)) throw new Error(`Duplicate option name "${name}" for agent ${agentId}`);
      optNames.add(name);
      if (!Array.isArray(o.resources) || o.resources.length === 0) {
        throw new Error(`Option "${name}" for agent ${agentId} must have non-empty resources`);
      }
      const uniqueRes = new Set();
      for (const rid of o.resources) {
        assertNonEmptyString(rid, "resource id");
        if (!resSetAll.has(rid)) throw new Error(`Unknown resource id: "${rid}"`);
        uniqueRes.add(rid);
      }
      norm.push({ name, resources: Array.from(uniqueRes) });
    }
    return norm;
  }

  #findActiveLease(state, { leaseId, agentId }) {
    if (leaseId) {
      const l = state.leases.find((x) => x.leaseId === leaseId);
      if (!l) throw new Error(`Unknown leaseId: ${leaseId}`);
      if (agentId && l.agentId !== agentId) {
        throw new Error(`Lease ${leaseId} belongs to "${l.agentId}", not "${agentId}"`);
      }
      return l;
    }
    assertNonEmptyString(agentId, "agentId");
    const active = state.leases.find((x) => x.agentId === agentId && ACTIVE_STATUSES.has(x.status));
    if (!active) {
      const returned = state.leases.find((x) => x.agentId === agentId && x.status === "RETURNED");
      if (returned) return returned;
      throw new Error(`No active lease found for agent "${agentId}"`);
    }
    return active;
  }

  #verifyHolderToken(leaseToken, lease) {
    if (leaseToken === undefined || leaseToken === null) {
      if (this.#requireTokens) {
        throw new Error(`Missing required leaseToken for lease ${lease.leaseId}`);
      }
      return;
    }
    const secret = this.#store.getSecretHex();
    const res = verifyLeaseToken(leaseToken, secret);
    if (!res.valid) throw new Error(`Invalid leaseToken: ${res.error}`);
    if (res.payload.leaseId !== lease.leaseId || res.payload.agentId !== lease.agentId) {
      throw new Error("leaseToken does not match target leaseId/agentId");
    }
    if (typeof lease.tokenEpoch === "number" && res.payload.tokenEpoch !== lease.tokenEpoch) {
      throw new Error("Stale leaseToken: lease was renewed with a newer tokenEpoch");
    }
    if (res.payload.expiresAt <= this.#now()) {
      throw new Error("leaseToken has expired");
    }
  }

  verifyToken(leaseToken) {
    const secret = this.#store.getSecretHex();
    const res = verifyLeaseToken(leaseToken, secret);
    if (!res.valid) return { valid: false, error: res.error };
    const now = this.#now();
    const expired = res.payload.expiresAt <= now;
    return { valid: !expired, expired, payload: res.payload };
  }

  // Register new resources (or increase capacity of existing resources safely)
  registerResources(resources) {
    if (!Array.isArray(resources) || resources.length === 0) {
      throw new Error("resources must be a non-empty array");
    }
    const now = this.#now();
    return this.#store.transact((state) => {
      this.#sweepExpired(state, now);
      const resMap = new Map(state.resources.map((r) => [r.id, r]));
      let totalCap = state.resources.reduce((acc, r) => acc + r.capacity, 0);
      const added = [];
      const updated = [];

      for (const raw of resources) {
        const item = typeof raw === "string" ? { id: raw, capacity: 1 } : raw;
        if (!item || typeof item !== "object") throw new TypeError("resource entry must be an object or string");
        assertNonEmptyString(item.id, "resource id");
        const cap = item.capacity === undefined ? 1 : item.capacity;
        if (!Number.isSafeInteger(cap) || cap < 1) {
          throw new RangeError(`Capacity for "${item.id}" must be a positive safe integer`);
        }
        const tags = Array.isArray(item.tags) ? item.tags.filter((t) => typeof t === "string") : [];

        const existing = resMap.get(item.id);
        if (existing) {
          if (cap < existing.capacity) {
            throw new RangeError(
              `Cannot decrease capacity of "${item.id}" via registerResources(); use removeResource()`
            );
          }
          const diff = cap - existing.capacity;
          if (totalCap > Number.MAX_SAFE_INTEGER - diff) {
            throw new RangeError("Total resource capacity exceeds MAX_SAFE_INTEGER");
          }
          totalCap += diff;
          existing.capacity = cap;
          if (tags.length > 0) existing.tags = Array.from(new Set([...existing.tags, ...tags]));
          updated.push({ id: existing.id, capacity: existing.capacity });
        } else {
          if (totalCap > Number.MAX_SAFE_INTEGER - cap) {
            throw new RangeError("Total resource capacity exceeds MAX_SAFE_INTEGER");
          }
          totalCap += cap;
          const rec = { id: item.id, capacity: cap, initialCapacity: cap, tags };
          state.resources.push(rec);
          resMap.set(item.id, rec);
          added.push({ id: rec.id, capacity: rec.capacity });
        }
      }

      appendAudit(state, { type: "REGISTER_RESOURCES", added: added.length, updated: updated.length }, now);
      return {
        commit: true,
        value: { added, updated, totalResources: state.resources.length },
      };
    });
  }

  canAdmit(agentId, options) {
    const now = this.#now();
    return this.#store.transact((state) => {
      const expiredCount = this.#sweepExpired(state, now);
      const normOpts = this.#normalizeOptions(state, agentId, options);
      if (state.leases.some((l) => l.agentId === agentId && ACTIVE_STATUSES.has(l.status))) {
        throw new Error(`Agent "${agentId}" already holds an active lease`);
      }
      const model = this.#buildEffectiveModel(state, { extraGrant: { agentId, options: normOpts } });
      const res = checkSafety(model.resources, model.grants);
      return {
        commit: expiredCount > 0,
        value: res.safe
          ? { admitted: true, witness: null }
          : { admitted: false, witness: res.witness },
      };
    });
  }

  maximizeFreedom(agentId, candidateOptions) {
    const now = this.#now();
    return this.#store.transact((state) => {
      const expiredCount = this.#sweepExpired(state, now);
      const normOpts = this.#normalizeOptions(state, agentId, candidateOptions);
      if (state.leases.some((l) => l.agentId === agentId && ACTIVE_STATUSES.has(l.status))) {
        throw new Error(`Agent "${agentId}" already holds an active lease`);
      }
      const base = this.#buildEffectiveModel(state);
      const accepted = [];
      const rejected = [];
      for (const opt of normOpts) {
        const chk = checkSafety(base.resources, [
          ...base.grants,
          { userId: agentId, options: [{ name: opt.name, resources: opt.resources.slice() }] },
        ]);
        if (chk.safe) accepted.push(opt.name);
        else rejected.push({ option: opt.name, witness: chk.witness });
      }
      return {
        commit: expiredCount > 0,
        value: { agentId, accepted, rejected },
      };
    });
  }

  reserveLease(agentId, options, { ttlMs, suggestSafeSubset = true } = {}) {
    const ttl = this.#validateTtl(ttlMs);
    const now = this.#now();
    const secretHex = this.#store.getSecretHex();

    return this.#store.transact((state) => {
      const expiredCount = this.#sweepExpired(state, now);
      const normOpts = this.#normalizeOptions(state, agentId, options);
      if (state.leases.some((l) => l.agentId === agentId && ACTIVE_STATUSES.has(l.status))) {
        throw new Error(`Agent "${agentId}" already holds an active lease`);
      }

      const model = this.#buildEffectiveModel(state, { extraGrant: { agentId, options: normOpts } });
      const res = checkSafety(model.resources, model.grants);

      if (!res.safe) {
        let safeSubset = null;
        if (suggestSafeSubset) {
          const base = this.#buildEffectiveModel(state);
          safeSubset = [];
          for (const opt of normOpts) {
            const chk = checkSafety(base.resources, [
              ...base.grants,
              { userId: agentId, options: [{ name: opt.name, resources: opt.resources.slice() }] },
            ]);
            if (chk.safe) safeSubset.push(opt.name);
          }
        }
        appendAudit(state, {
          type: "LEASE_REJECTED",
          agentId,
          demand: res.witness.demand,
          capacity: res.witness.capacity,
        }, now);
        return {
          commit: expiredCount > 0,
          value: {
            admitted: false,
            agentId,
            witness: res.witness,
            safeSubset,
          },
        };
      }

      const leaseId = `ls_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const expiresAt = now + ttl;
      const lease = {
        leaseId,
        agentId,
        options: normOpts,
        status: "ISSUED",
        chosenOption: null,
        boundResource: null,
        tokenEpoch: 1,
        issuedAt: now,
        expiresAt,
        updatedAt: now,
      };
      state.leases.push(lease);

      const tokenPayload = {
        leaseId,
        agentId,
        options: normOpts,
        tokenEpoch: 1,
        issuedAt: now,
        expiresAt,
        stateVersion: state.stateVersion + 1,
      };
      const leaseToken = mintLeaseToken(tokenPayload, secretHex);

      appendAudit(state, { type: "LEASE_ISSUED", leaseId, agentId, options: normOpts.length, expiresAt }, now);
      return {
        commit: true,
        value: {
          admitted: true,
          leaseId,
          agentId,
          status: "ISSUED",
          options: normOpts,
          issuedAt: now,
          expiresAt,
          leaseToken,
          witness: null,
        },
      };
    });
  }

  commitChoice({ leaseId, agentId, optionName, leaseToken }) {
    assertNonEmptyString(optionName, "optionName");
    const now = this.#now();

    return this.#store.transact((state) => {
      const expiredCount = this.#sweepExpired(state, now);
      const lease = this.#findActiveLease(state, { leaseId, agentId });
      this.#verifyHolderToken(leaseToken, lease);

      if (lease.status === "EXPIRED") {
        return { commit: expiredCount > 0, value: { error: `Lease ${lease.leaseId} has expired` } };
      }
      if (lease.status === "RETURNED" || lease.status === "REVOKED" || lease.status === "COMPLETED") {
        throw new Error(`Cannot commit choice on lease in status ${lease.status}`);
      }
      const opt = lease.options.find((o) => o.name === optionName);
      if (!opt) {
        throw new Error(`Option "${optionName}" is not granted in lease ${lease.leaseId}`);
      }
      if (lease.chosenOption !== null) {
        if (lease.chosenOption === optionName) {
          return {
            commit: expiredCount > 0,
            value: {
              leaseId: lease.leaseId,
              agentId: lease.agentId,
              status: lease.status,
              chosenOption: optionName,
              boundResource: lease.boundResource,
              idempotent: true,
            },
          };
        }
        throw new Error(`Lease ${lease.leaseId} already committed to "${lease.chosenOption}"`);
      }

      lease.chosenOption = optionName;
      lease.status = "CHOSEN";
      lease.updatedAt = now;
      appendAudit(state, { type: "CHOICE_COMMITTED", leaseId: lease.leaseId, agentId: lease.agentId, optionName }, now);

      return {
        commit: true,
        value: {
          leaseId: lease.leaseId,
          agentId: lease.agentId,
          status: "CHOSEN",
          chosenOption: optionName,
          resources: opt.resources.slice(),
          idempotent: false,
        },
      };
    });
  }

  // Explicit return receipt for uncommitted offline lease (ISSUED -> RETURNED)
  returnLease({ leaseId, agentId, leaseToken }) {
    const now = this.#now();
    return this.#store.transact((state) => {
      const expiredCount = this.#sweepExpired(state, now);
      const lease = this.#findActiveLease(state, { leaseId, agentId });
      this.#verifyHolderToken(leaseToken, lease);

      if (lease.status === "EXPIRED") {
        return {
          commit: expiredCount > 0,
          value: { leaseId: lease.leaseId, agentId: lease.agentId, status: "EXPIRED" },
        };
      }
      if (lease.status === "RETURNED") {
        return {
          commit: expiredCount > 0,
          value: { leaseId: lease.leaseId, agentId: lease.agentId, status: "RETURNED", idempotent: true },
        };
      }
      if (lease.status !== "ISSUED") {
        throw new Error(`Cannot return lease in status ${lease.status}; use completeLease() for committed work`);
      }
      lease.status = "RETURNED";
      lease.updatedAt = now;
      appendAudit(state, { type: "LEASE_RETURNED", leaseId: lease.leaseId, agentId: lease.agentId }, now);
      return {
        commit: true,
        value: { leaseId: lease.leaseId, agentId: lease.agentId, status: "RETURNED", idempotent: false },
      };
    });
  }

  // Reclaim ONLY RETURNED or EXPIRED leases (never steals active offline ISSUED or CHOSEN/BOUND leases!)
  revokeLease({ leaseId, agentId }) {
    const now = this.#now();
    return this.#store.transact((state) => {
      const expiredCount = this.#sweepExpired(state, now);
      const lease = this.#findActiveLease(state, { leaseId, agentId });
      if (lease.status === "ISSUED") {
        throw new Error(
          `Cannot unilaterally revoke active offline lease ${lease.leaseId} before returnLease() or TTL expiry`
        );
      }
      if (lease.status === "CHOSEN" || lease.status === "BOUND") {
        throw new Error(
          `Cannot revoke committed/bound lease ${lease.leaseId}; holder must call completeLease() or expire`
        );
      }
      if (lease.status === "REVOKED") {
        return {
          commit: expiredCount > 0,
          value: { leaseId: lease.leaseId, agentId: lease.agentId, status: "REVOKED", idempotent: true },
        };
      }
      lease.status = "REVOKED";
      lease.updatedAt = now;
      appendAudit(state, { type: "LEASE_REVOKED", leaseId: lease.leaseId, agentId: lease.agentId }, now);
      return {
        commit: true,
        value: { leaseId: lease.leaseId, agentId: lease.agentId, status: "REVOKED", idempotent: false },
      };
    });
  }

  // Mark committed/bound agent work finished and release capacity cleanly
  completeLease({ leaseId, agentId, leaseToken }) {
    const now = this.#now();
    return this.#store.transact((state) => {
      const expiredCount = this.#sweepExpired(state, now);
      const lease = this.#findActiveLease(state, { leaseId, agentId });
      this.#verifyHolderToken(leaseToken, lease);

      if (lease.status === "COMPLETED") {
        return {
          commit: expiredCount > 0,
          value: { leaseId: lease.leaseId, agentId: lease.agentId, status: "COMPLETED", idempotent: true },
        };
      }
      if (!ACTIVE_STATUSES.has(lease.status) && lease.status !== "EXPIRED") {
        throw new Error(`Cannot complete lease in status ${lease.status}`);
      }
      const released = lease.boundResource;
      lease.status = "COMPLETED";
      lease.updatedAt = now;
      appendAudit(state, {
        type: "LEASE_COMPLETED",
        leaseId: lease.leaseId,
        agentId: lease.agentId,
        releasedResource: released,
      }, now);
      return {
        commit: true,
        value: {
          leaseId: lease.leaseId,
          agentId: lease.agentId,
          status: "COMPLETED",
          releasedResource: released,
        },
      };
    });
  }

  renewLease({ leaseId, agentId, leaseToken, ttlMs }) {
    const ttl = this.#validateTtl(ttlMs);
    const now = this.#now();
    const secretHex = this.#store.getSecretHex();

    return this.#store.transact((state) => {
      const expiredCount = this.#sweepExpired(state, now);
      const lease = this.#findActiveLease(state, { leaseId, agentId });
      this.#verifyHolderToken(leaseToken, lease);
      if (!ACTIVE_STATUSES.has(lease.status)) {
        throw new Error(`Cannot renew lease ${lease.leaseId} in status ${lease.status}`);
      }
      lease.expiresAt = now + ttl;
      lease.tokenEpoch = (lease.tokenEpoch || 1) + 1;
      lease.updatedAt = now;
      const refreshedToken = mintLeaseToken(
        {
          leaseId: lease.leaseId,
          agentId: lease.agentId,
          options: lease.options,
          tokenEpoch: lease.tokenEpoch,
          issuedAt: lease.issuedAt,
          expiresAt: lease.expiresAt,
          stateVersion: state.stateVersion + 1,
        },
        secretHex
      );
      appendAudit(state, { type: "LEASE_RENEWED", leaseId: lease.leaseId, expiresAt: lease.expiresAt }, now);
      return {
        commit: true,
        value: {
          leaseId: lease.leaseId,
          agentId: lease.agentId,
          status: lease.status,
          expiresAt: lease.expiresAt,
          leaseToken: refreshedToken,
        },
      };
    });
  }

  // Settlement: preview=true gives tentative matching; preview=false binds ALL active committed leases!
  settle({ preview = false } = {}) {
    const now = this.#now();
    return this.#store.transact((state) => {
      const expiredCount = this.#sweepExpired(state, now);
      const capMap = new Map(state.resources.map((r) => [r.id, r.capacity]));
      const alreadyBound = {};
      const toMatch = [];
      const uncommitted = [];

      for (const l of state.leases) {
        if (l.status === "BOUND") {
          alreadyBound[l.agentId] = l.boundResource;
          capMap.set(l.boundResource, capMap.get(l.boundResource) - 1);
        } else if (l.status === "CHOSEN") {
          const opt = l.options.find((o) => o.name === l.chosenOption);
          toMatch.push({ lease: l, userId: l.agentId, resources: opt.resources.slice() });
        } else if (l.status === "ISSUED") {
          if (l.options.length === 1) {
            toMatch.push({ lease: l, userId: l.agentId, resources: l.options[0].resources.slice() });
          } else {
            uncommitted.push(l.agentId);
          }
        }
      }

      if (!preview && uncommitted.length > 0) {
        throw new Error(`Cannot finalize settlement while agents remain uncommitted: ${uncommitted.join(", ")}`);
      }

      const remResources = state.resources.map((r) => ({ id: r.id, capacity: capMap.get(r.id) }));
      const matchRes = solveMatching(remResources, toMatch);
      if (!matchRes.matched) {
        throw new Error("Internal invariant violation: active leases failed capacitated settlement");
      }

      const assignments = { ...alreadyBound };
      for (const item of toMatch) {
        const rid = matchRes.assignments.get(item.userId);
        assignments[item.userId] = rid;
        if (!preview) {
          if (item.lease.chosenOption === null) item.lease.chosenOption = item.lease.options[0].name;
          item.lease.boundResource = rid;
          item.lease.status = "BOUND";
          item.lease.updatedAt = now;
        }
      }

      if (!preview) {
        appendAudit(state, { type: "SETTLED", boundCount: Object.keys(assignments).length }, now);
      }

      return {
        commit: !preview || expiredCount > 0,
        value: {
          preview,
          settled: !preview,
          assignments,
          uncommittedAgents: uncommitted,
        },
      };
    });
  }

  simulateResourceLoss(resourceId, delta = 1) {
    assertNonEmptyString(resourceId, "resourceId");
    if (!Number.isSafeInteger(delta) || delta < 1) {
      throw new RangeError("delta must be a positive safe integer");
    }
    const now = this.#now();
    return this.#store.transact((state) => {
      const expiredCount = this.#sweepExpired(state, now);
      const r = state.resources.find((x) => x.id === resourceId);
      if (!r) throw new Error(`Unknown resource id: ${resourceId}`);
      if (delta > r.capacity) {
        throw new RangeError(`delta (${delta}) exceeds capacity (${r.capacity}) of ${resourceId}`);
      }
      const model = this.#buildEffectiveModel(state, { resourceDelta: { id: resourceId, delta: -delta } });
      if (model.impossibleCapacity) {
        return {
          commit: expiredCount > 0,
          value: {
            resourceId,
            delta,
            newCapacity: r.capacity - delta,
            safe: false,
            slack: -(delta - model.remaining),
            reason: "Already bound leases exceed reduced capacity",
            witness: null,
          },
        };
      }
      const analysis = solveMaxDeficit(model.resources, model.grants);
      return {
        commit: expiredCount > 0,
        value: {
          resourceId,
          delta,
          newCapacity: r.capacity - delta,
          safe: analysis.safe,
          slack: analysis.slack,
          criticalResources: analysis.criticalResources,
          witness: analysis.witness,
        },
      };
    });
  }

  removeResource(resourceId, delta = 1) {
    assertNonEmptyString(resourceId, "resourceId");
    if (!Number.isSafeInteger(delta) || delta < 1) {
      throw new RangeError("delta must be a positive safe integer");
    }
    const now = this.#now();
    return this.#store.transact((state) => {
      const expiredCount = this.#sweepExpired(state, now);
      const r = state.resources.find((x) => x.id === resourceId);
      if (!r) throw new Error(`Unknown resource id: ${resourceId}`);
      if (delta > r.capacity) {
        throw new RangeError(`delta (${delta}) exceeds capacity (${r.capacity}) of ${resourceId}`);
      }
      const model = this.#buildEffectiveModel(state, { resourceDelta: { id: resourceId, delta: -delta } });
      if (model.impossibleCapacity) {
        return {
          commit: expiredCount > 0,
          value: { removed: false, resourceId, remainingCapacity: r.capacity, reason: "Bound leases exceed reduced capacity" },
        };
      }
      const chk = checkSafety(model.resources, model.grants);
      if (!chk.safe) {
        return {
          commit: expiredCount > 0,
          value: { removed: false, resourceId, remainingCapacity: r.capacity, witness: chk.witness },
        };
      }
      r.capacity -= delta;
      appendAudit(state, { type: "REMOVE_RESOURCE", resourceId, delta, remainingCapacity: r.capacity }, now);
      return {
        commit: true,
        value: { removed: true, resourceId, remainingCapacity: r.capacity, witness: null },
      };
    });
  }

  analyzeSafety() {
    const now = this.#now();
    return this.#store.transact((state) => {
      const expiredCount = this.#sweepExpired(state, now);
      const model = this.#buildEffectiveModel(state);
      const analysis = solveMaxDeficit(model.resources, model.grants);
      const minimalCore = analysis.safe ? null : minimizeCore(model.resources, model.grants);

      const counts = { ISSUED: 0, CHOSEN: 0, BOUND: 0, RETURNED: 0, REVOKED: 0, COMPLETED: 0, EXPIRED: 0 };
      for (const l of state.leases) {
        counts[l.status] = (counts[l.status] || 0) + 1;
      }

      return {
        commit: expiredCount > 0,
        value: {
          stateVersion: state.stateVersion,
          safe: analysis.safe,
          slack: analysis.slack,
          maxDeficit: analysis.maxDeficit,
          criticalResources: analysis.criticalResources,
          witness: analysis.witness,
          minimalCore,
          leaseCounts: counts,
          resources: state.resources.map((r) => ({ id: r.id, capacity: r.capacity, tags: r.tags.slice() })),
          activeLeases: state.leases
            .filter((l) => ACTIVE_STATUSES.has(l.status))
            .map((l) => ({
              leaseId: l.leaseId,
              agentId: l.agentId,
              status: l.status,
              chosenOption: l.chosenOption,
              boundResource: l.boundResource,
              expiresAt: l.expiresAt,
              options: l.options.map((o) => ({ name: o.name, resources: o.resources.slice() })),
            })),
        },
      };
    });
  }

  getAuditLog(limit = 50) {
    const state = this.#store.read();
    return state.audit.slice(-limit);
  }

  getStateSnapshot() {
    const now = this.#now();
    return this.#store.transact((state) => {
      const expiredCount = this.#sweepExpired(state, now);
      return { commit: expiredCount > 0, value: structuredClone(state) };
    });
  }

  // Hard PreToolUse Hook Enforcement:
  // Enforces non-expired lease + commit-before-write + online premature-binding theorem:
  // Agent u may physically access resource r iff:
  //   1) u is already BOUND to r, OR
  //   2) u has committed to option c_u containing r (or autoCommit is unambiguous) AND
  //      Safe(U \ {u}, R[cap(r) - 1]) holds — mathematically proving no uncommitted peer's guarantee is broken!
  authorizeToolAccess({
    agentId,
    resourceId,
    leaseToken = null,
    strict = false,
    autoCommit = false,
  }) {
    assertNonEmptyString(agentId, "agentId");
    assertNonEmptyString(resourceId, "resourceId");
    const now = this.#now();

    return this.#store.transact((state) => {
      const expiredCount = this.#sweepExpired(state, now);
      const isWinFile = process.platform === "win32" && resourceId.startsWith("file:");
      const managed = state.resources.find((r) =>
        isWinFile && r.id.startsWith("file:")
          ? r.id.toLowerCase() === resourceId.toLowerCase()
          : r.id === resourceId
      );
      const canonicalResourceId = managed ? managed.id : resourceId;

      if (!managed) {
        if (!strict) {
          return {
            commit: expiredCount > 0,
            value: { allowed: true, managed: false, reason: "Resource is not managed by CHORUS" },
          };
        }
        return {
          commit: expiredCount > 0,
          value: { allowed: false, managed: false, code: "UNMANAGED_STRICT", reason: `Resource "${resourceId}" is not registered in strict mode` },
        };
      }

      const lease = state.leases.find((l) => l.agentId === agentId && ACTIVE_STATUSES.has(l.status));
      if (!lease) {
        const hadExpired = state.leases.some((l) => l.agentId === agentId && l.status === "EXPIRED");
        return {
          commit: expiredCount > 0,
          value: {
            allowed: false,
            managed: true,
            code: hadExpired ? "LEASE_EXPIRED" : "NO_ACTIVE_LEASE",
            reason: hadExpired
              ? `Lease for agent "${agentId}" has expired; call chorus_reserve_lease again`
              : `Agent "${agentId}" holds no active CHORUS lease covering "${resourceId}"`,
          },
        };
      }

      try {
        this.#verifyHolderToken(leaseToken, lease);
      } catch (err) {
        return {
          commit: expiredCount > 0,
          value: { allowed: false, managed: true, code: "INVALID_TOKEN", reason: err.message },
        };
      }

      // Case 1: Already BOUND to a concrete resource
      if (lease.status === "BOUND") {
        if (lease.boundResource === canonicalResourceId) {
          return {
            commit: expiredCount > 0,
            value: { allowed: true, managed: true, status: "BOUND", leaseId: lease.leaseId, boundResource: canonicalResourceId },
          };
        }
        return {
          commit: expiredCount > 0,
          value: {
            allowed: false,
            managed: true,
            code: "BOUND_TO_OTHER_RESOURCE",
            reason: `Agent "${agentId}" is bound to "${lease.boundResource}" and cannot access "${canonicalResourceId}"`,
          },
        };
      }

      // Case 2: ISSUED (uncommitted) — enforce commit-before-write (atomically, without mutating on failure!)
      let pendingAutoCommitOption = null;
      let effectiveChosenOption = lease.chosenOption;

      if (lease.status === "ISSUED") {
        const matchingOpts = lease.options.filter((o) => o.resources.includes(canonicalResourceId));
        if (matchingOpts.length === 0) {
          return {
            commit: expiredCount > 0,
            value: {
              allowed: false,
              managed: true,
              code: "RESOURCE_NOT_IN_LEASE",
              reason: `Resource "${canonicalResourceId}" is not in any granted option for agent "${agentId}"`,
            },
          };
        }
        if (matchingOpts.length === 1 && (autoCommit || lease.options.length === 1)) {
          pendingAutoCommitOption = matchingOpts[0].name;
          effectiveChosenOption = matchingOpts[0].name;
        } else {
          return {
            commit: expiredCount > 0,
            value: {
              allowed: false,
              managed: true,
              code: "COMMIT_REQUIRED",
              reason: `Agent "${agentId}" must call chorus_commit_choice before accessing "${canonicalResourceId}"`,
              candidateOptions: matchingOpts.map((o) => o.name),
            },
          };
        }
      }

      // Case 3: Verify resource belongs to committed option AND check Online Safe Binding Theorem!
      const chosenOpt = lease.options.find((o) => o.name === effectiveChosenOption);
      if (!chosenOpt.resources.includes(canonicalResourceId)) {
        return {
          commit: expiredCount > 0,
          value: {
            allowed: false,
            managed: true,
            code: "OUTSIDE_COMMITTED_OPTION",
            reason: `Agent "${agentId}" committed to option "${effectiveChosenOption}" (${chosenOpt.resources.join(", ")}), which excludes "${canonicalResourceId}"`,
          },
        };
      }

      // Online Safe Binding Theorem: Safe(U \ {u}, R[cap(r) - 1])
      const bindModel = this.#buildEffectiveModel(state, {
        excludeLeaseId: lease.leaseId,
        resourceDelta: { id: canonicalResourceId, delta: -1 },
      });
      if (bindModel.impossibleCapacity) {
        return {
          commit: expiredCount > 0,
          value: {
            allowed: false,
            managed: true,
            code: "CAPACITY_EXHAUSTED",
            reason: `Resource "${canonicalResourceId}" has 0 remaining unbound capacity`,
          },
        };
      }

      const safeCheck = checkSafety(bindModel.resources, bindModel.grants);
      if (!safeCheck.safe) {
        const safeAlternatives = [];
        for (const altRes of chosenOpt.resources) {
          if (altRes === canonicalResourceId) continue;
          const altModel = this.#buildEffectiveModel(state, {
            excludeLeaseId: lease.leaseId,
            resourceDelta: { id: altRes, delta: -1 },
          });
          if (!altModel.impossibleCapacity && checkSafety(altModel.resources, altModel.grants).safe) {
            safeAlternatives.push(altRes);
          }
        }
        return {
          commit: expiredCount > 0,
          value: {
            allowed: false,
            managed: true,
            code: "PREMATURE_BINDING_CONFLICT",
            reason: `Binding "${agentId}" to "${canonicalResourceId}" now would violate an uncommitted peer's CHORUS guarantee`,
            safeAlternatives,
            witness: safeCheck.witness,
          },
        };
      }

      // Atomic transition: apply auto-commit (if any) + ONLINE_BOUND together!
      if (pendingAutoCommitOption !== null) {
        lease.chosenOption = pendingAutoCommitOption;
        appendAudit(state, {
          type: "AUTO_COMMITTED",
          leaseId: lease.leaseId,
          agentId,
          optionName: lease.chosenOption,
        }, now);
      }
      lease.boundResource = canonicalResourceId;
      lease.status = "BOUND";
      lease.updatedAt = now;
      appendAudit(state, {
        type: "ONLINE_BOUND",
        leaseId: lease.leaseId,
        agentId,
        resourceId: canonicalResourceId,
        optionName: lease.chosenOption,
      }, now);

      return {
        commit: true,
        value: {
          allowed: true,
          managed: true,
          status: "BOUND",
          leaseId: lease.leaseId,
          chosenOption: lease.chosenOption,
          boundResource: canonicalResourceId,
        },
      };
    });
  }
}
