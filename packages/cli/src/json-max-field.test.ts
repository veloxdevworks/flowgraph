import { expect, it } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

it("--json cuts large fields of node.end and run.end, and --json-max-field 0 keeps them", () => {
  const dir = mkdtempSync(join(tmpdir(), "fg-json-max-"));
  const bin = resolve(import.meta.dirname, "../dist/bin.js");
  const cli = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: "utf8", timeout: 25000 });
  const events = (stdout: string) => stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as { type: string; data: Record<string, any>; seq: number });
  try {
    writeFileSync(join(dir, "flow.yaml"), JSON.stringify({
      apiVersion: "flowgraph/v1", kind: "Graph", metadata: { name: "big-output" },
      state: { channels: { out: { type: "object" } } },
      nodes: [{ id: "make", type: "shell", with: { command: process.execPath, args: ["-e", "process.stdout.write('x'.repeat(40000))"], output: { to: "out" } } }],
      edges: [{ from: "START", to: "make" }, { from: "make", to: "END" }],
      runtime: { checkpoint: { enabled: false } },
    }));
    const cut = cli("run", "flow.yaml", "--json");
    expect(cut.status, cut.stderr).toBe(0);
    const end = events(cut.stdout).find((e) => e.type === "run.end")!;
    expect(end.data["state"].out.stdout).toMatchObject({ __truncated: true, originalBytes: 40000 });
    expect(end.data["state"].out.stdout.preview).toHaveLength(8192);
    expect(events(cut.stdout).find((e) => e.type === "node.end")!.data["update"]?.out?.stdout).toMatchObject({ __truncated: true });

    const small = cli("run", "flow.yaml", "--json", "--json-max-field", "100");
    expect(events(small.stdout).find((e) => e.type === "run.end")!.data["state"].out.stdout.preview).toHaveLength(100);

    const whole = cli("run", "flow.yaml", "--json", "--json-max-field", "0");
    expect(events(whole.stdout).find((e) => e.type === "run.end")!.data["state"].out.stdout).toHaveLength(40000);

    const bad = cli("run", "flow.yaml", "--json", "--json-max-field", "lots");
    expect(bad.status).not.toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
