import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { GraphSpec } from "@flowgraph/spec";
import { mcpHostView } from "./preflight-graph.js";
import { mcpHostDiagnostics } from "./runtime/mcp-host.js";

let dir: string;
const graph = (name: string, nodes: unknown[], extra: Record<string, unknown> = {}) => ({
  apiVersion: "flowgraph/v1",
  kind: "Graph",
  metadata: { name },
  nodes,
  edges: [
    { from: "START", to: (nodes[0] as { id: string }).id },
    { from: (nodes[0] as { id: string }).id, to: "END" },
  ],
  ...extra,
});

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "fg-mcp-host-view-"));
  // child/ has its own agents folder: the agent resolves from the child file's folder.
  await fs.mkdir(path.join(dir, "child", "agents", "triager"), { recursive: true });
  await fs.writeFile(
    path.join(dir, "child", "agents", "triager", "AGENT.md"),
    "---\nname: triager\ntools:\n  - { mcp: linear }\n---\nTriage.\n",
  );
  await fs.writeFile(
    path.join(dir, "child", "child.json"),
    JSON.stringify(
      graph("child", [{ id: "triage", type: "agent", with: { agent: "./agents/triager", prompt: "go" } }]),
    ),
  );
  await fs.writeFile(
    path.join(dir, "parent.json"),
    JSON.stringify(graph("parent", [{ id: "sub", type: "subgraph", uses: "./child/child.json" }])),
  );
});
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("mcpHostView", () => {
  it("embeds `uses:` files with their own AGENT.md defaults, so the caller's MCP checks see them", async () => {
    const parent = JSON.parse(await fs.readFile(path.join(dir, "parent.json"), "utf8")) as GraphSpec;
    const view = await mcpHostView(parent, { cwd: dir });
    const diags = mcpHostDiagnostics(view, { hostName: "test" });
    expect(diags).toEqual([
      expect.objectContaining({ code: "MCP_SERVER_UNKNOWN", message: expect.stringContaining("linear") }),
    ]);
    // The authored graph is left untouched.
    expect((parent.nodes[0] as { spec?: unknown }).spec).toBeUndefined();
    // Declared by the caller: the subgraph shares its servers.
    const declared = { ...parent, mcpServers: { linear: { transport: "stdio", command: "linear-mcp" } } } as GraphSpec;
    expect(mcpHostDiagnostics(await mcpHostView(declared, { cwd: dir }), { hostName: "test" })).toEqual([]);
  });

  it("leaves a subgraph file that does not load as it is, and stops at a cycle", async () => {
    const spec = graph("broken", [{ id: "sub", type: "subgraph", uses: "./missing.json" }]) as unknown as GraphSpec;
    const view = await mcpHostView(spec, { cwd: dir });
    expect((view.nodes[0] as { spec?: unknown }).spec).toBeUndefined();
    const self = graph("self", [{ id: "sub", type: "subgraph", uses: "./self.json" }]) as unknown as GraphSpec;
    const selfView = await mcpHostView(self, { cwd: dir }, new Set([path.join(dir, "self.json")]));
    expect((selfView.nodes[0] as { spec?: unknown }).spec).toBeUndefined();
  });
});
