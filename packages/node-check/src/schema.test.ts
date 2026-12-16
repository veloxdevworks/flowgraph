import { describe, expect, it } from "vitest";
import { CheckWithSchema } from "./schema.js";

const run = { command: "pnpm", args: ["exec", "biome", "lint", "."] };

describe("CheckWithSchema", () => {
  it("accepts the minimal form and the full form", () => {
    expect(CheckWithSchema.safeParse({ tool: "tsc", run: { command: "tsc" } }).success).toBe(true);
    expect(
      CheckWithSchema.safeParse({
        tool: "biome",
        run: { ...run, cwd: "{{ state.worktree.path }}", timeout: "10m", env: { CI: "1" } },
        report: { from: "file", path: "reports/biome.sarif", format: "sarif" },
        baseline: { ref: "{{ state.baseRef }}", install: ["pnpm", "install", "--frozen-lockfile"] },
        gate: { failOn: "new", minSeverity: "error" },
        output: { to: "lintResult" },
        strict: true,
      }).success,
    ).toBe(true);
  });

  it("needs a tool label and a command", () => {
    expect(CheckWithSchema.safeParse({ run }).success).toBe(false);
    expect(CheckWithSchema.safeParse({ tool: "x" }).success).toBe(false);
  });

  it("refuses templates and white space in the command, as the shell node does", () => {
    expect(CheckWithSchema.safeParse({ tool: "x", run: { command: "{{ state.cmd }}" } }).success).toBe(false);
    expect(CheckWithSchema.safeParse({ tool: "x", run: { command: "pnpm exec biome" } }).success).toBe(false);
  });

  it("ties report.path to from: file", () => {
    expect(CheckWithSchema.safeParse({ tool: "x", run, report: { from: "file", format: "sarif" } }).success).toBe(false);
    expect(CheckWithSchema.safeParse({ tool: "x", run, report: { path: "r.xml", format: "junit" } }).success).toBe(false);
  });

  it("needs a baseline for failOn: new", () => {
    expect(CheckWithSchema.safeParse({ tool: "x", run, gate: { failOn: "new" } }).success).toBe(false);
    expect(CheckWithSchema.safeParse({ tool: "x", run, gate: { failOn: "any" } }).success).toBe(true);
  });

  it("refuses a templated install command and unknown keys", () => {
    expect(CheckWithSchema.safeParse({ tool: "x", run, baseline: { ref: "main", install: ["{{ x }}"] } }).success).toBe(false);
    expect(CheckWithSchema.safeParse({ tool: "x", run, typo: 1 }).success).toBe(false);
    expect(CheckWithSchema.safeParse({ tool: "x", run: { ...run, shell: true } }).success).toBe(false);
  });

  it("defaults minSeverity to warning", () => {
    expect(CheckWithSchema.parse({ tool: "x", run, gate: {} }).gate?.minSeverity).toBe("warning");
  });
});
