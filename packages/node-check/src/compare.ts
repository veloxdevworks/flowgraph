import { SEVERITY_RANK, type CheckCounts, type CheckStatus, type Finding, type RawFinding, type Severity } from "./types.js";

export function atLeast(severity: Severity, min: Severity): boolean {
  return SEVERITY_RANK[severity] >= SEVERITY_RANK[min];
}

export interface Comparison {
  /** Head findings in report order, each marked new or not. */
  findings: Finding[];
  newCount: number;
  /** Base findings with no counterpart at head. */
  fixed: number;
}

/**
 * Multiset comparison by fingerprint: when head has 3 of a fingerprint and base has 2, the first
 * 2 at head are existing and the third is new. Without a base every finding is new.
 */
export function compareFindings(head: readonly RawFinding[], base: readonly RawFinding[] | undefined): Comparison {
  const remaining = new Map<string, number>();
  for (const f of base ?? []) remaining.set(f.fingerprint, (remaining.get(f.fingerprint) ?? 0) + 1);
  let newCount = 0;
  const findings = head.map((f): Finding => {
    const left = remaining.get(f.fingerprint) ?? 0;
    if (left > 0) {
      remaining.set(f.fingerprint, left - 1);
      return { ...f, new: false };
    }
    newCount++;
    return { ...f, new: true };
  });
  let fixed = 0;
  for (const n of remaining.values()) fixed += n;
  return { findings, newCount, fixed };
}

export function countBySeverity(findings: readonly RawFinding[]): Record<string, number> {
  const counts: Record<string, number> = { error: 0, warning: 0, note: 0 };
  for (const f of findings) counts[f.severity] = (counts[f.severity] ?? 0) + 1;
  return counts;
}

/** New findings first, then by severity, each group keeping report order. */
export function orderFindings(findings: readonly Finding[]): Finding[] {
  return findings
    .map((f, index) => ({ f, index }))
    .sort(
      (a, b) =>
        Number(b.f.new) - Number(a.f.new) ||
        SEVERITY_RANK[b.f.severity] - SEVERITY_RANK[a.f.severity] ||
        a.index - b.index,
    )
    .map((x) => x.f);
}

export type FailOn = "new" | "any" | "none";

/** The verdict for a tool that ran and whose report was read. Crashes are decided before this. */
export function gateStatus(failOn: FailOn, counts: Pick<CheckCounts, "total" | "new">): Exclude<CheckStatus, "error"> {
  if (failOn === "none") return "passed";
  const blocking = failOn === "new" ? counts.new : counts.total;
  return blocking > 0 ? "failed" : "passed";
}
