import { registry } from "@flowgraph/core";
import { checkNode } from "./node.js";

/** Register the `check` node type with `@flowgraph/core` (idempotent). Runs on import. */
export function registerCheckNode(): void {
  if (!registry.has(checkNode.type)) registry.register(checkNode);
}

registerCheckNode();

export { checkNode, CHECK_FAILED, FINDINGS_CAP } from "./node.js";
export { CheckWithSchema, type CheckWith } from "./schema.js";
export {
  type CheckResult,
  type CheckStatus,
  type CheckCounts,
  type Finding,
  type RawFinding,
  type ReportFormat,
  type Severity,
  ReportParseError,
} from "./types.js";
export { parseSarif, parseJunit, parseJsonLines, parseReport, exitCodeFindings } from "./parsers.js";
export { fingerprintOf, normalizeMessage, normalizePath } from "./fingerprint.js";
export { compareFindings, gateStatus, orderFindings, type FailOn } from "./compare.js";
