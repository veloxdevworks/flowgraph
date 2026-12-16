import { createHash } from "node:crypto";
import * as path from "node:path";

/** Numbers and runs of white space collapse, so "3 errors in 12ms" and "5 errors in 9ms" match. */
export function normalizeMessage(message: string): string {
  return message.replace(/\d+(?:\.\d+)?/g, "#").replace(/\s+/g, " ").trim();
}

/**
 * A finding's path as a stable, comparable string: posix separators, no `file://`, no leading
 * `./`, and relative to `cwd` when it sits inside it. A path outside `cwd` stays absolute.
 */
export function normalizePath(raw: string, cwd: string): string {
  let p = raw.trim();
  if (p.startsWith("file://")) {
    p = p.slice("file://".length);
    // file:///C:/x on Windows leaves "/C:/x"; file:///tmp/x leaves "/tmp/x".
    if (/^\/[A-Za-z]:[\\/]/.test(p)) p = p.slice(1);
    try {
      p = decodeURIComponent(p);
    } catch {
      /* keep the raw text */
    }
  }
  p = p.replace(/\\/g, "/");
  if (path.posix.isAbsolute(p) || /^[A-Za-z]:\//.test(p)) {
    const base = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
    if (p === base) return ".";
    if (p.startsWith(`${base}/`)) p = p.slice(base.length + 1);
    return p;
  }
  const normalized = path.posix.normalize(p);
  return normalized.startsWith("./") ? normalized.slice(2) : normalized;
}

/**
 * Stable identity of a finding: rule, normalized path and message with numbers and white space
 * collapsed. The line is left out on purpose, so code that moved is not new.
 */
export function fingerprintOf(ruleId: string, filePath: string | undefined, message: string): string {
  return createHash("sha256")
    .update(JSON.stringify([ruleId, filePath ?? "", normalizeMessage(message)]))
    .digest("hex")
    .slice(0, 16);
}
