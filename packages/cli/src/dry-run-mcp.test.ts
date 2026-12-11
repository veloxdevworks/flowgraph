import { afterEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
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

function cli(args: string[], cwd: string) {
  const r = spawnSync(process.execPath, [resolve(import.meta.dirname, "../dist/bin.js"), ...args], {
    cwd,
    encoding: "utf8",
    timeout: 25_000,
    env: { ...process.env, CI: "1" },
  });
  return { status: r.status, output: r.stdout + r.stderr };
}

/** A graph whose only MCP use is an AGENT.md default tool, on a connector this CLI does not have. */
function agentDefaultMcpGraph(root: string): void {
  mkdirSync(join(root, "agents", "triager"), { recursive: true });
  writeFileSync(
    join(root, "agents", "triager", "AGENT.md"),
    "---\nname: triager\ndescription: Triage\ntools:\n  - { mcp: jira, tools: [search] }\n---\nTriage the ticket.\n",
  );
  writeFileSync(
    join(root, "flow.yaml"),
    JSON.stringify({
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "agent-default-mcp" },
      mcpServers: { jira: { connector: "jira" } },
      nodes: [{ id: "triage", type: "agent", provider: "opus", with: { agent: "./agents/triager", prompt: "go" } }],
      edges: [{ from: "START", to: "triage" }, { from: "triage", to: "END" }],
    }),
  );
}

it("counts an AGENT.md default MCP tool as a server use in validate", () => {
  dir = mkdtempSync(join(tmpdir(), "fg-agent-mcp-cli-"));
  mkdirSync(join(dir, "agents", "triager"), { recursive: true });
  writeFileSync(
    join(dir, "agents", "triager", "AGENT.md"),
    "---\nname: triager\ndescription: Triage\ntools:\n  - { mcp: linear, tools: [search] }\n---\nTriage.\n",
  );
  writeFileSync(
    join(dir, "flow.yaml"),
    JSON.stringify({
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "agent-default-mcp" },
      nodes: [{ id: "triage", type: "agent", with: { agent: "./agents/triager", prompt: "go" } }],
      edges: [{ from: "START", to: "triage" }, { from: "triage", to: "END" }],
    }),
  );
  const { status, output } = cli(["validate", "flow.yaml"], dir);
  expect(status, output).not.toBe(0);
  expect(output).toMatch(/MCP_SERVER_UNKNOWN/);
  expect(output).toMatch(/linear/);
}, 60_000);

it("--dry-run is not refused for an MCP connector the CLI does not have; a real run is", () => {
  dir = mkdtempSync(join(tmpdir(), "fg-agent-mcp-dry-"));
  agentDefaultMcpGraph(dir);
  const dry = cli(["run", "flow.yaml", "--dry-run", "--json"], dir);
  expect(dry.status, dry.output).toBe(0);
  expect(dry.output).toMatch(/MCP_CONNECTOR_UNKNOWN/);
  expect(dry.output).toMatch(/dry run: MCP is not connected/);
  const real = cli(["run", "flow.yaml", "--json"], dir);
  expect(real.status, real.output).not.toBe(0);
  expect(real.output).toMatch(/MCP_CONNECTOR_UNKNOWN/);
}, 60_000);

it("counts an AGENT.md default MCP tool inside a `uses:` subgraph file, resolved from that file's folder", () => {
  dir = mkdtempSync(join(tmpdir(), "fg-agent-mcp-sub-"));
  mkdirSync(join(dir, "child", "agents", "triager"), { recursive: true });
  writeFileSync(
    join(dir, "child", "agents", "triager", "AGENT.md"),
    "---\nname: triager\ndescription: Triage\ntools:\n  - { mcp: linear, tools: [search] }\n---\nTriage.\n",
  );
  writeFileSync(
    join(dir, "child", "child.json"),
    JSON.stringify({
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "child" },
      nodes: [{ id: "triage", type: "agent", with: { agent: "./agents/triager", prompt: "go" } }],
      edges: [{ from: "START", to: "triage" }, { from: "triage", to: "END" }],
    }),
  );
  const parent = (mcpServers?: Record<string, unknown>) =>
    JSON.stringify({
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "parent" },
      ...(mcpServers ? { mcpServers } : {}),
      nodes: [{ id: "sub", type: "subgraph", uses: "./child/child.json" }],
      edges: [{ from: "START", to: "sub" }, { from: "sub", to: "END" }],
    });
  writeFileSync(join(dir, "flow.yaml"), parent());
  const missing = cli(["validate", "flow.yaml"], dir);
  expect(missing.status, missing.output).not.toBe(0);
  expect(missing.output).toMatch(/MCP_SERVER_UNKNOWN/);
  expect(missing.output).toMatch(/linear/);
  // The subgraph uses its caller's servers: declaring it in the parent is enough.
  writeFileSync(join(dir, "flow.yaml"), parent({ linear: { transport: "stdio", command: "linear-mcp" } }));
  const declared = cli(["validate", "flow.yaml"], dir);
  expect(declared.output).not.toMatch(/MCP_SERVER_UNKNOWN/);
}, 60_000);

it("validate --dry-run accepts what run --dry-run accepts; plain validate still reports the connector", () => {
  dir = mkdtempSync(join(tmpdir(), "fg-agent-mcp-validate-dry-"));
  agentDefaultMcpGraph(dir);
  const plain = cli(["validate", "flow.yaml"], dir);
  expect(plain.status, plain.output).toBe(2);
  expect(plain.output).toMatch(/MCP_CONNECTOR_UNKNOWN/);
  const dry = cli(["validate", "flow.yaml", "--dry-run"], dir);
  expect(dry.status, dry.output).toBe(0);
  expect(dry.output).toMatch(/MCP_CONNECTOR_UNKNOWN/);
  expect(dry.output).toMatch(/dry run: MCP is not connected/);
}, 60_000);
