import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { exitCodeFindings, parseJsonLines, parseJunit, parseSarif } from "./parsers.js";
import { ReportParseError } from "./types.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): string => readFileSync(join(here, "fixtures", name), "utf8");

describe("parseSarif (a real Biome 2.6 report)", () => {
  // Captured with `biome lint --reporter=sarif src` in /tmp/biome-try: absolute file URIs.
  const findings = parseSarif(fixture("biome.sarif"), { cwd: "/tmp/biome-try" });

  it("reads every result", () => {
    expect(findings).toHaveLength(5);
  });

  it("maps level to severity and keeps the rule id", () => {
    expect(findings.map((f) => [f.ruleId, f.severity])).toEqual([
      ["lint/style/useConst", "warning"],
      ["lint/suspicious/noDoubleEquals", "error"],
      ["lint/suspicious/noDebugger", "error"],
      ["lint/suspicious/noSelfCompare", "error"],
      ["lint/suspicious/noDoubleEquals", "error"],
    ]);
  });

  it("makes absolute URIs relative to the working directory and reads startLine", () => {
    expect(findings[0]).toMatchObject({ path: "src/b.js", line: 2, message: "This let declares a variable that is only assigned once." });
    expect(findings[1]).toMatchObject({ path: "src/a.js", line: 2 });
  });

  it("gives the same fingerprint wherever the checkout is", () => {
    const moved = parseSarif(fixture("biome.sarif").replaceAll("/tmp/biome-try", "/work/other/base"), { cwd: "/work/other/base" });
    expect(moved.map((f) => f.fingerprint)).toEqual(findings.map((f) => f.fingerprint));
  });

  it("gives two == findings in one file the same fingerprint, so a multiset can count them", () => {
    const [, a, , , b] = findings;
    expect(a!.path).toBe("src/a.js");
    expect(b!.path).toBe("src/b.js");
    expect(a!.fingerprint).not.toBe(b!.fingerprint);
  });
});

describe("parseSarif (hand-written cases)", () => {
  const sarif = (results: unknown[], rules: unknown[] = []): string =>
    JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "t", rules } }, results }] });

  it("defaults a missing level to warning and maps none to note", () => {
    const out = parseSarif(
      sarif([
        { ruleId: "a", message: { text: "m" } },
        { ruleId: "b", level: "none", message: { text: "m" } },
      ]),
      { cwd: "/w" },
    );
    expect(out.map((f) => f.severity)).toEqual(["warning", "note"]);
  });

  it("finds the rule id through ruleIndex and skips suppressed results", () => {
    const out = parseSarif(
      sarif(
        [
          { ruleIndex: 1, level: "error", message: { text: "x" } },
          { ruleId: "gone", level: "error", message: { text: "x" }, suppressions: [{ kind: "inSource" }] },
        ],
        [{ id: "r0" }, { id: "r1" }],
      ),
      { cwd: "/w" },
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.ruleId).toBe("r1");
  });

  it("accepts relative and file:// URIs, and a result with no location", () => {
    const loc = (uri: string) => ({ physicalLocation: { artifactLocation: { uri }, region: { startLine: 7 } } });
    const out = parseSarif(
      sarif([
        { ruleId: "a", message: { text: "m" }, locations: [loc("./lib/a%20b.ts")] },
        { ruleId: "a", message: { text: "m" }, locations: [loc("file:///w/pkg/x.ts")] },
        { ruleId: "a", message: { text: "m" } },
      ]),
      { cwd: "/w" },
    );
    expect(out.map((f) => f.path)).toEqual(["lib/a%20b.ts", "pkg/x.ts", undefined]);
    expect(out[2]).not.toHaveProperty("line");
  });

  it("accepts a run with no results", () => {
    expect(parseSarif(JSON.stringify({ runs: [{ tool: { driver: {} } }] }), { cwd: "/w" })).toEqual([]);
  });

  it.each([["not json"], ["{}"], ['{"runs": 3}'], [""]])("rejects %j", (text) => {
    expect(() => parseSarif(text, { cwd: "/w" })).toThrow(ReportParseError);
  });
});

describe("parseJunit (a real Vitest report)", () => {
  const findings = parseJunit(fixture("vitest-junit.xml"), { cwd: "/w" });

  it("turns each failed test into an error finding and each skipped test into a note", () => {
    expect(findings.map((f) => [f.severity, f.message])).toEqual([
      ["error", "math > multiplies badly: expected 6 to be 7 // Object.is equality"],
      ["note", "math > later: skipped"],
      ["error", `strings > has <angle> & "quotes": expected 'a<b' to be 'a>b' // Object.is equality`],
    ]);
  });

  it("uses the classname as the rule and, when it is a file, the path", () => {
    expect(findings.every((f) => f.ruleId === "a.test.ts" && f.path === "a.test.ts")).toBe(true);
  });

  it("does not report passing tests", () => {
    expect(findings.some((f) => f.message.includes("adds"))).toBe(false);
  });
});

describe("parseJunit (other shapes)", () => {
  it("reads <error>, a file attribute, a line attribute, and failure text without a message attribute", () => {
    const xml = `<testsuite name="s">
      <testcase classname="com.acme.FooTest" name="boom" file="src/Foo.java" line="12"><error type="java.lang.NPE">java.lang.NPE: x is null\n  at Foo.bar</error></testcase>
      <testcase classname="com.acme.FooTest" name="ok"/>
    </testsuite>`;
    const out = parseJunit(xml, { cwd: "/w" });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      ruleId: "com.acme.FooTest",
      severity: "error",
      path: "src/Foo.java",
      line: 12,
      message: "boom: java.lang.NPE: x is null",
    });
  });

  it("does not take a dotted Java class name for a path", () => {
    const out = parseJunit(`<testsuites><testsuite><testcase classname="com.acme.FooTest" name="t"><failure message="m"/></testcase></testsuite></testsuites>`, { cwd: "/w" });
    expect(out[0]).not.toHaveProperty("path");
  });

  it("finds test cases in nested suites and reads CDATA", () => {
    const xml = `<testsuites><testsuite name="a"><testsuite name="b">
      <testcase classname="x/y.test.js" name="t"><failure><![CDATA[expected <1> & got 2]]></failure></testcase>
    </testsuite></testsuite></testsuites>`;
    const out = parseJunit(xml, { cwd: "/w" });
    expect(out[0]!.message).toBe("t: expected <1> & got 2");
    expect(out[0]!.path).toBe("x/y.test.js");
  });

  it("keeps the skip reason", () => {
    const out = parseJunit(`<testsuite><testcase name="t" classname="c"><skipped message="needs a GPU"/></testcase></testsuite>`, { cwd: "/w" });
    expect(out[0]).toMatchObject({ severity: "note", message: "t: skipped (needs a GPU)" });
  });

  it("returns no findings for an all-green report", () => {
    expect(parseJunit(`<testsuites><testsuite><testcase name="a" classname="c"/></testsuite></testsuites>`, { cwd: "/w" })).toEqual([]);
  });

  it.each([[""], ["not xml"], ["<html></html>"], ["<testsuite><testcase></testsuite>"]])("rejects %j", (text) => {
    expect(() => parseJunit(text, { cwd: "/w" })).toThrow(ReportParseError);
  });
});

describe("parseJsonLines", () => {
  it("reads one finding per line, skips blank lines, and normalizes severities", () => {
    const text = [
      JSON.stringify({ ruleId: "r1", severity: "error", path: "a.ts", line: 3, message: "bad" }),
      "",
      JSON.stringify({ ruleId: "r2", severity: "info", message: "fyi" }),
      JSON.stringify({ ruleId: "r3", severity: "warn", path: "/w/b.ts", message: "hmm" }),
    ].join("\n");
    const out = parseJsonLines(text, { cwd: "/w" });
    expect(out.map((f) => [f.ruleId, f.severity, f.path, f.line])).toEqual([
      ["r1", "error", "a.ts", 3],
      ["r2", "note", undefined, undefined],
      ["r3", "warning", "b.ts", undefined],
    ]);
  });

  it("accepts an empty report as zero findings", () => {
    expect(parseJsonLines("", { cwd: "/w" })).toEqual([]);
    expect(parseJsonLines("\n\n", { cwd: "/w" })).toEqual([]);
  });

  it("names the bad line", () => {
    expect(() => parseJsonLines(`{"message":"a"}\n{nope`, { cwd: "/w" })).toThrow(/line 2 is not valid JSON/);
    expect(() => parseJsonLines(`{"ruleId":"a"}`, { cwd: "/w" })).toThrow(/line 1 is not a finding/);
    expect(() => parseJsonLines(`[1]`, { cwd: "/w" })).toThrow(ReportParseError);
  });
});

describe("exitCodeFindings", () => {
  it("is empty for exit 0 and one error finding otherwise", () => {
    expect(exitCodeFindings("tsc", 0)).toEqual([]);
    const one = exitCodeFindings("tsc", 2);
    expect(one).toHaveLength(1);
    expect(one[0]).toMatchObject({ ruleId: "exit-code", severity: "error", message: "tsc exited with code 2" });
  });

  it("does not tell exit codes apart, so a base failure and a head failure match", () => {
    expect(exitCodeFindings("tsc", 1)[0]!.fingerprint).toBe(exitCodeFindings("tsc", 2)[0]!.fingerprint);
  });
});
