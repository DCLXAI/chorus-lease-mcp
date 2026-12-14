// HMAC-SHA256 tamper-evident capability lease tokens (zero external dependencies)
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const TOKEN_PREFIX = "cl1";

function canonicalize(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalize).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalize(value[k])).join(",") + "}";
}

function toBase64Url(bufOrStr) {
  return Buffer.from(bufOrStr, "utf8").toString("base64url");
}

function sign(encodedPayload, secretHex) {
  return createHmac("sha256", Buffer.from(secretHex, "hex"))
    .update(`${TOKEN_PREFIX}.${encodedPayload}`)
    .digest("base64url");
}

export function generateSecretHex() {
  return randomBytes(32).toString("hex");
}

export function loadOrCreateSecret(secretPath) {
  mkdirSync(dirname(secretPath), { recursive: true });
  if (existsSync(secretPath)) {
    const existing = readFileSync(secretPath, "utf8").trim();
    if (/^[0-9a-f]{64}$/i.test(existing)) return existing;
  }
  const fresh = generateSecretHex();
  try {
    writeFileSync(secretPath, fresh + "\n", { flag: "wx", mode: 0o600 });
    return fresh;
  } catch (err) {
    if (err && (err.code === "EEXIST" || err.code === "EPERM" || err.code === "EBUSY")) {
      return readFileSync(secretPath, "utf8").trim();
    }
    throw err;
  }
}

export function mintLeaseToken(payload, secretHex) {
  const encoded = toBase64Url(canonicalize(payload));
  const sig = sign(encoded, secretHex);
  return `${TOKEN_PREFIX}.${encoded}.${sig}`;
}

export function verifyLeaseToken(token, secretHex) {
  if (typeof token !== "string") {
    return { valid: false, error: "Token must be a string" };
  }
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) {
    return { valid: false, error: "Malformed token format" };
  }
  const [, encoded, providedSig] = parts;
  const expectedSig = sign(encoded, secretHex);
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { valid: false, error: "Invalid token signature" };
  }
  try {
    const json = Buffer.from(encoded, "base64url").toString("utf8");
    const payload = JSON.parse(json);
    return { valid: true, payload };
  } catch {
    return { valid: false, error: "Corrupted token payload" };
  }
}
