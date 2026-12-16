import type { Artifact } from "@flowgraph/spec";

export type Severity = "error" | "warning" | "note";

export const SEVERITY_RANK: Readonly<Record<Severity, number>> = { note: 0, warning: 1, error: 2 };

export type ReportFormat = "sarif" | "junit" | "json-lines" | "exit-code";

/** A finding as a parser reports it: no `new` flag yet, since that comes from the comparison. */
export interface RawFinding {
  ruleId: string;
  severity: Severity;
  path?: string;
  line?: number;
  message: string;
  fingerprint: string;
}

export interface Finding extends RawFinding {
  new: boolean;
}

export type CheckStatus = "passed" | "failed" | "error";

export interface CheckCounts {
  total: number;
  new: number;
  fixed: number;
  bySeverity: Record<string, number>;
}

export interface CheckResult {
  status: CheckStatus;
  tool: string;
  exitCode: number | null;
  counts: CheckCounts;
  findings: Finding[];
  truncated: boolean;
  report: Artifact | null;
  baseRef?: string;
  /** Why the status is `error`, or what the exit code meant; `null` otherwise. */
  reason: string | null;
  durationMs: number;
}

/** Thrown by a parser when the report is not the format it was declared to be. */
export class ReportParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportParseError";
  }
}
