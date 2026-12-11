import { afterEach, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

it("--dry-run never connects to MCP servers or asks for OAuth", () => {
  dir = mkdtempSync(join(tmpdir(), "fg-dry-mcp-cli-"));
  writeFileSync(
    join(dir, "flow.yaml"),
    JSON.stringify({
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "dry-mcp" },
      mcpServers: {
        jira: { transport: "stdio", command: "does-not-exist-jira-mcp" },
        // Needs OAuth: a real run would try to log in here.
        remote: { transport: "http", url: "https://127.0.0.1:9/mcp", auth: { type: "oauth2" } },
      },
      state: { channels: { out: { type: "object" } } },
      nodes: [
        { id: "ask", type: "mcp", with: { server: "remote", tool: "whoami", output: { to: "out" } } },
        { id: "triage", type: "agent", provider: "opus", with: { prompt: "triage", tools: [{ mcp: "jira", tools: ["search"] }] } },
      ],
      edges: [
        { from: "START", to: "ask" },
        { from: "ask", to: "triage" },
        { from: "triage", to: "END" },
      ],
    }),
  );
  const run = spawnSync(
    process.execPath,
    [resolve(import.meta.dirname, "../dist/bin.js"), "run", "flow.yaml", "--dry-run", "--json"],
    { cwd: dir, encoding: "utf8", timeout: 25_000, env: { ...process.env, CI: "1" } },
  );
  const output = run.stdout + run.stderr;
  expect(run.status, output).toBe(0);
  expect(output).not.toMatch(/oauth|log in|login/i);
}, 60_000);
