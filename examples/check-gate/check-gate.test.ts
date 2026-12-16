import { describe, it, expect } from "vitest";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadGraph, validateSpec, compileGraph } from "@flowgraph/core";
import "@flowgraph/node-check";

const here = path.dirname(fileURLToPath(import.meta.url));
const graphPath = path.join(here, "check-gate.graph.yaml");

async function run(target: string) {
  const { spec } = await loadGraph(graphPath);
  expect(spec).toBeTruthy();
  expect(validateSpec(spec!).filter((d) => d.severity === "error")).toHaveLength(0);
  const compiled = await compileGraph(spec!, { cwd: here });
  return compiled.run({ input: { target }, threadId: `check-gate-${target.replace(/\W+/g, "-")}` });
}

describe("check-gate example", () => {
  it("routes a clean directory to ship", async () => {
    const r = await run("fixtures/clean");
    expect(r.status).toBe("completed");
    expect((r.state["lintResult"] as { status: string }).status).toBe("passed");
    expect(String(r.state["outcome"]).trim()).toBe("ship: no findings");
  });

  it("routes findings to fix, with normalized findings and a tracked report", async () => {
    const r = await run("fixtures/dirty");
    expect(r.status).toBe("completed");
    const result = r.state["lintResult"] as {
      status: string;
      counts: { total: number };
      findings: Array<{ path: string; line: number }>;
      report: { path: string };
    };
    expect(result.status).toBe("failed");
    expect(result.counts.total).toBe(2);
    expect(result.findings.map((f) => `${f.path}:${f.line}`)).toEqual(["src/add.js:2", "src/add.js:5"]);
    expect(result.report.path).toMatch(/^\.flowgraph\/artifacts\/.+\/lint\//);
    expect(String(r.state["outcome"])).toContain("fix: 2 finding(s), first: // TODO handle overflow");
  });

  it("routes a check that could not run to broken, never to ship", async () => {
    const r = await run("fixtures/missing");
    expect(r.status).toBe("completed");
    expect((r.state["lintResult"] as { status: string }).status).toBe("error");
    expect(String(r.state["outcome"])).toMatch(/^broken: /);
  });
});
