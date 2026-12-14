// Zero-dependency, ReDoS-safe glob matcher for CHORUS managed file-bundle resources.
// Supports '*', '**', '?', POSIX '/' path normalization, and case-insensitive matching on Windows.

function normalizeRelPath(p) {
  return String(p).replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
}

function matchSegment(patternSeg, pathSeg, ignoreCase) {
  const pat = ignoreCase ? patternSeg.toLowerCase() : patternSeg;
  const txt = ignoreCase ? pathSeg.toLowerCase() : pathSeg;

  // DP/two-pointer wildcard matcher (* and ?) — strictly O(|pat| * |txt|), zero ReDoS risk!
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (ti < txt.length) {
    if (pi < pat.length && (pat[pi] === "?" || pat[pi] === txt[ti])) {
      pi++;
      ti++;
    } else if (pi < pat.length && pat[pi] === "*") {
      starIdx = pi;
      matchIdx = ti;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pat.length && pat[pi] === "*") pi++;
  return pi === pat.length;
}

function isAbsolutePosixOrWin(p) {
  return p.startsWith("/") || /^[A-Za-z]:\//.test(p);
}

export function matchGlob(pattern, targetPath, { ignoreCase = process.platform === "win32" } = {}) {
  if (typeof pattern !== "string" || pattern.length === 0) return false;
  const pNorm = normalizeRelPath(pattern);
  const tNorm = normalizeRelPath(targetPath);

  // Prevent workspace-relative globs (like "**") from matching out-of-workspace absolute paths or ".." traversals
  const pAbs = isAbsolutePosixOrWin(pNorm);
  const tAbs = isAbsolutePosixOrWin(tNorm);
  if (pAbs !== tAbs) return false;

  const pSegs = pNorm.split("/").filter((s) => s.length > 0);
  const tSegs = tNorm.split("/").filter((s) => s.length > 0);
  if (pSegs.includes("..") || tSegs.includes("..")) return false;

  // Memoized DP over segment indices (at most |pSegs| * |tSegs| states)
  const memo = new Map();
  function dp(pi, ti) {
    if (pi === pSegs.length && ti === tSegs.length) return true;
    if (pi === pSegs.length) return false;
    const key = pi * (tSegs.length + 1) + ti;
    if (memo.has(key)) return memo.get(key);

    let ok = false;
    if (pSegs[pi] === "**") {
      // '**' matches 0 or more path segments
      ok = dp(pi + 1, ti) || (ti < tSegs.length && dp(pi, ti + 1));
    } else if (ti < tSegs.length && matchSegment(pSegs[pi], tSegs[ti], ignoreCase)) {
      ok = dp(pi + 1, ti + 1);
    }

    memo.set(key, ok);
    return ok;
  }

  return dp(0, 0);
}
