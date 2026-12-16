import { fingerprintOf, normalizePath } from "./fingerprint.js";
import { ReportParseError, type RawFinding, type ReportFormat, type Severity } from "./types.js";
import { descendants, parseXml, type XmlElement } from "./xml.js";

export interface ParseOptions {
  /** Directory the tool ran in: absolute finding paths inside it become relative. */
  cwd: string;
}

const MAX_MESSAGE = 1000;

function clip(text: string): string {
  const t = text.trim();
  return t.length > MAX_MESSAGE ? `${t.slice(0, MAX_MESSAGE - 1)}…` : t;
}

function build(
  ruleId: string,
  severity: Severity,
  rawPath: string | undefined,
  line: number | undefined,
  message: string,
  cwd: string,
): RawFinding {
  const filePath = rawPath ? normalizePath(rawPath, cwd) : undefined;
  const msg = clip(message) || "(no message)";
  return {
    ruleId,
    severity,
    ...(filePath ? { path: filePath } : {}),
    ...(line !== undefined ? { line } : {}),
    message: msg,
    fingerprint: fingerprintOf(ruleId, filePath, msg),
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function positiveInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
}

// ── SARIF 2.1.0 ──────────────────────────────────────────────────────────────

/** SARIF `level` to a severity. A result with no level is a warning, as the SARIF spec says. */
function sarifSeverity(level: unknown): Severity {
  if (level === "error") return "error";
  if (level === "note" || level === "none") return "note";
  return "warning";
}

export function parseSarif(text: string, opts: ParseOptions): RawFinding[] {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new ReportParseError(`SARIF report is not valid JSON: ${(err as Error).message}`);
  }
  if (!isRecord(doc) || !Array.isArray(doc["runs"])) {
    throw new ReportParseError('SARIF report has no "runs" array');
  }
  const out: RawFinding[] = [];
  for (const run of doc["runs"]) {
    if (!isRecord(run)) continue;
    const driver = isRecord(run["tool"]) && isRecord(run["tool"]["driver"]) ? run["tool"]["driver"] : {};
    const rules = Array.isArray(driver["rules"]) ? driver["rules"] : [];
    const results = Array.isArray(run["results"]) ? run["results"] : [];
    for (const result of results) {
      if (!isRecord(result)) continue;
      // A suppressed result was accepted by someone: it is not a finding.
      if (Array.isArray(result["suppressions"]) && result["suppressions"].length > 0) continue;
      const rule = isRecord(result["rule"]) ? result["rule"] : undefined;
      const index = typeof result["ruleIndex"] === "number" ? result["ruleIndex"] : undefined;
      const indexed = index !== undefined && isRecord(rules[index]) ? rules[index] : undefined;
      const ruleId =
        stringOf(result["ruleId"]) ?? stringOf(rule?.["id"]) ?? stringOf(indexed?.["id"]) ?? "unknown";
      const message = isRecord(result["message"])
        ? (stringOf(result["message"]["text"]) ?? stringOf(result["message"]["markdown"]) ?? "")
        : "";
      const location = Array.isArray(result["locations"]) && isRecord(result["locations"][0]) ? result["locations"][0] : undefined;
      const physical = isRecord(location?.["physicalLocation"]) ? location["physicalLocation"] : undefined;
      const artifact = isRecord(physical?.["artifactLocation"]) ? physical["artifactLocation"] : undefined;
      const region = isRecord(physical?.["region"]) ? physical["region"] : undefined;
      out.push(
        build(ruleId, sarifSeverity(result["level"]), stringOf(artifact?.["uri"]), positiveInt(region?.["startLine"]), message, opts.cwd),
      );
    }
  }
  return out;
}

function stringOf(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

// ── JUnit XML ────────────────────────────────────────────────────────────────

const PATH_LIKE = /[\\/]|\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|cs|php|swift|scala|c|cc|cpp|h|hpp)$/i;

function firstLine(text: string): string {
  return text.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
}

function junitFinding(testcase: XmlElement, opts: ParseOptions): RawFinding | undefined {
  const failure = testcase.children.find((c) => c.name === "failure" || c.name === "error");
  const skipped = testcase.children.find((c) => c.name === "skipped");
  if (!failure && !skipped) return undefined;
  const classname = testcase.attrs["classname"];
  const name = testcase.attrs["name"] ?? "";
  const ruleId = classname || name || "unknown";
  const file = testcase.attrs["file"] || (classname && PATH_LIKE.test(classname) ? classname : undefined);
  const line = testcase.attrs["line"] ? positiveInt(Number(testcase.attrs["line"])) : undefined;
  if (failure) {
    const detail = failure.attrs["message"] || firstLine(failure.text) || failure.attrs["type"] || "test failed";
    // The test name is part of the message: two tests of one class are two findings.
    return build(ruleId, "error", file, line, name ? `${name}: ${firstLine(detail) || detail}` : detail, opts.cwd);
  }
  const why = skipped?.attrs["message"] || firstLine(skipped?.text ?? "");
  return build(ruleId, "note", file, line, `${name || "test"}: skipped${why ? ` (${firstLine(why)})` : ""}`, opts.cwd);
}

export function parseJunit(text: string, opts: ParseOptions): RawFinding[] {
  if (text.trim() === "") throw new ReportParseError("JUnit report is empty");
  const root = parseXml(text);
  if (root.name !== "testsuites" && root.name !== "testsuite" && root.name !== "testcase") {
    throw new ReportParseError(`JUnit report: unexpected root element <${root.name}>`);
  }
  const cases = root.name === "testcase" ? [root] : descendants(root, "testcase");
  const out: RawFinding[] = [];
  for (const testcase of cases) {
    const finding = junitFinding(testcase, opts);
    if (finding) out.push(finding);
  }
  return out;
}

// ── json-lines ───────────────────────────────────────────────────────────────

function lineSeverity(raw: unknown): Severity {
  const s = typeof raw === "string" ? raw.toLowerCase() : "";
  if (s === "error" || s === "err" || s === "fatal" || s === "critical" || s === "high") return "error";
  if (s === "note" || s === "info" || s === "notice" || s === "hint" || s === "low") return "note";
  return "warning";
}

/** One JSON object per line: `ruleId`, `severity`, `path?`, `line?`, `message`. Blank lines are skipped. */
export function parseJsonLines(text: string, opts: ParseOptions): RawFinding[] {
  const out: RawFinding[] = [];
  const lines = text.split(/\r?\n/);
  for (let n = 0; n < lines.length; n++) {
    const raw = lines[n]!.trim();
    if (raw === "") continue;
    let obj: unknown;
    try {
      obj = JSON.parse(raw);
    } catch {
      throw new ReportParseError(`json-lines report: line ${n + 1} is not valid JSON`);
    }
    if (!isRecord(obj) || typeof obj["message"] !== "string") {
      throw new ReportParseError(`json-lines report: line ${n + 1} is not a finding object with a "message"`);
    }
    out.push(
      build(
        stringOf(obj["ruleId"]) ?? "unknown",
        lineSeverity(obj["severity"]),
        stringOf(obj["path"]),
        positiveInt(obj["line"]),
        obj["message"],
        opts.cwd,
      ),
    );
  }
  return out;
}

// ── exit-code ────────────────────────────────────────────────────────────────

export function exitCodeFindings(tool: string, exitCode: number | null): RawFinding[] {
  if (exitCode === 0) return [];
  return [build("exit-code", "error", undefined, undefined, `${tool} exited with code ${exitCode ?? "unknown"}`, "")];
}

/** Parse a report in a declared format. `exit-code` has no report to read. */
export function parseReport(format: Exclude<ReportFormat, "exit-code">, text: string, opts: ParseOptions): RawFinding[] {
  switch (format) {
    case "sarif":
      return parseSarif(text, opts);
    case "junit":
      return parseJunit(text, opts);
    case "json-lines":
      return parseJsonLines(text, opts);
  }
}
