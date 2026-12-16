import { describe, expect, it } from "vitest";
import { compareFindings, countBySeverity, gateStatus, orderFindings, atLeast } from "./compare.js";
import { fingerprintOf, normalizeMessage, normalizePath } from "./fingerprint.js";
import type { RawFinding, Severity } from "./types.js";

function f(ruleId: string, path: string, message: string, severity: Severity = "error", line = 1): RawFinding {
  return { ruleId, severity, path, line, message, fingerprint: fingerprintOf(ruleId, path, message) };
}

describe("fingerprint", () => {
  it("collapses numbers and white space in the message", () => {
    expect(normalizeMessage("  3 errors   in 12.5ms\n at line 40 ")).toBe("# errors in #ms at line #");
    expect(fingerprintOf("r", "a.ts", "found 3 problems")).toBe(fingerprintOf("r", "a.ts", "found   40 problems"));
  });

  it("ignores the line, so moved code is not new", () => {
    expect(f("r", "a.ts", "m", "error", 3).fingerprint).toBe(f("r", "a.ts", "m", "error", 300).fingerprint);
  });

  it("tells rules, paths and messages apart", () => {
    const base = fingerprintOf("r", "a.ts", "m");
    expect(fingerprintOf("s", "a.ts", "m")).not.toBe(base);
    expect(fingerprintOf("r", "b.ts", "m")).not.toBe(base);
    expect(fingerprintOf("r", "a.ts", "n")).not.toBe(base);
    expect(fingerprintOf("r", undefined, "m")).not.toBe(base);
  });

  it("does not let the fields run together", () => {
    expect(fingerprintOf("ab", "c", "m")).not.toBe(fingerprintOf("a", "bc", "m"));
  });

  it("normalizes paths", () => {
    expect(normalizePath("/w/src/a.ts", "/w")).toBe("src/a.ts");
    expect(normalizePath("/w/src/a.ts", "/w/")).toBe("src/a.ts");
    expect(normalizePath("./src//a.ts", "/w")).toBe("src/a.ts");
    expect(normalizePath("src\\a.ts", "/w")).toBe("src/a.ts");
    expect(normalizePath("file:///w/src/a.ts", "/w")).toBe("src/a.ts");
    expect(normalizePath("file:///C:/w/a.ts", "C:/w")).toBe("a.ts");
    expect(normalizePath("/elsewhere/a.ts", "/w")).toBe("/elsewhere/a.ts");
    expect(normalizePath("/wx/a.ts", "/w")).toBe("/wx/a.ts");
    expect(normalizePath("/w", "/w")).toBe(".");
  });
});

describe("compareFindings", () => {
  it("is a multiset comparison: 3 at head and 2 at base leaves 1 new", () => {
    const head = [f("r", "a.ts", "m", "error", 1), f("r", "a.ts", "m", "error", 2), f("r", "a.ts", "m", "error", 3)];
    const base = [f("r", "a.ts", "m", "error", 10), f("r", "a.ts", "m", "error", 20)];
    const out = compareFindings(head, base);
    expect(out.findings.map((x) => x.new)).toEqual([false, false, true]);
    expect(out.newCount).toBe(1);
    expect(out.fixed).toBe(0);
  });

  it("counts a finding gone from head as fixed, once per missing copy", () => {
    const base = [f("r", "a.ts", "m"), f("r", "a.ts", "m"), f("s", "b.ts", "n"), f("s", "c.ts", "n")];
    const head = [f("r", "a.ts", "m"), f("s", "b.ts", "n")];
    const out = compareFindings(head, base);
    expect(out.newCount).toBe(0);
    expect(out.fixed).toBe(2);
  });

  it("treats a finding on a moved line as existing", () => {
    const out = compareFindings([f("r", "a.ts", "m", "error", 99)], [f("r", "a.ts", "m", "error", 4)]);
    expect(out.findings[0]!.new).toBe(false);
  });

  it("marks everything new without a base, and nothing fixed", () => {
    const out = compareFindings([f("r", "a.ts", "m"), f("r", "a.ts", "n")], undefined);
    expect(out.findings.map((x) => x.new)).toEqual([true, true]);
    expect(out.fixed).toBe(0);
  });

  it("an empty base makes everything new", () => {
    expect(compareFindings([f("r", "a.ts", "m")], []).newCount).toBe(1);
  });
});

describe("ordering and counts", () => {
  it("puts new findings first, then errors before warnings, keeping report order within a group", () => {
    const head = [
      f("old-warn", "a", "1", "warning"),
      f("new-note", "a", "2", "note"),
      f("old-err", "a", "3", "error"),
      f("new-err", "a", "4", "error"),
      f("new-warn", "a", "5", "warning"),
    ];
    const base = [head[0]!, head[2]!];
    const out = orderFindings(compareFindings(head, base).findings);
    expect(out.map((x) => x.ruleId)).toEqual(["new-err", "new-warn", "new-note", "old-err", "old-warn"]);
  });

  it("zero-fills the severities", () => {
    expect(countBySeverity([f("r", "a", "m", "warning")])).toEqual({ error: 0, warning: 1, note: 0 });
  });

  it("compares severities", () => {
    expect(atLeast("error", "warning")).toBe(true);
    expect(atLeast("note", "warning")).toBe(false);
    expect(atLeast("warning", "warning")).toBe(true);
  });
});

describe("gateStatus", () => {
  it.each([
    ["any", { total: 2, new: 0 }, "failed"],
    ["any", { total: 0, new: 0 }, "passed"],
    ["new", { total: 5, new: 0 }, "passed"],
    ["new", { total: 5, new: 1 }, "failed"],
    ["none", { total: 5, new: 5 }, "passed"],
  ] as const)("failOn %s with %j is %s", (failOn, counts, expected) => {
    expect(gateStatus(failOn, counts)).toBe(expected);
  });
});
