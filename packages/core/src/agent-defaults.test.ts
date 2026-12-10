import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "./compiler.js";
import { loadAgentDef } from "./agents/loader.js";
import { preflightGraphAgents } from "./preflight-graph.js";
import { createScriptedProvider, registerTool } from "./providers/index.js";
import type { AgentRequest } from "./providers/types.js";

let dir: string;
const write = async (name: string, frontMatter: string) => {
  await fs.mkdir(path.join(dir, "agents", name), { recursive: true });
  await fs.writeFile(path.join(dir, "agents", name, "AGENT.md"), `---\nname: ${name}\n${frontMatter}---\nYou are ${name}.\n`);
};

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "fg-agent-defaults-"));
  registerTool({ name: "defaults_tool", handler: () => "ok" });
  await write("classifier", [
    "description: Labels a ticket",
    "input: A support ticket's text.",
    "provider: fast",
    "model: small-1",
    "thinking: { effort: low }",
    "tools: [{ function: defaults_tool }]",
    "schema:",
    "  type: object",
    "  properties: { label: { type: string } }",
    "  required: [label]",
    "sandbox: readonly",
    "",
  ].join("\n"));
});
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

function graph(node: Record<string, unknown>, extra: Record<string, unknown> = {}): GraphSpec {
  return {
    metadata: { name: "agent-defaults" },
    state: { channels: { answer: { type: "object" } } },
    nodes: [{ id: "n", type: "agent", ...node }],
    edges: [{ from: "START", to: "n" }, { from: "n", to: "END" }],
    runtime: { checkpoint: { enabled: false } },
    ...extra,
  } as unknown as GraphSpec;
}
function capture(name: string, seen: AgentRequest[]) {
  return createScriptedProvider(name, (req) => { seen.push(req); return { output: { label: "bug" }, stopReason: "done" }; }, { thinking: ["effort"] });
}

describe("AGENT.md defaults (S2)", () => {
  it("reads the new front-matter fields", async () => {
    const { agent, diagnostics } = await loadAgentDef(path.join(dir, "agents", "classifier"));
    expect(diagnostics).toEqual([]);
    expect(agent?.frontMatter).toMatchObject({ input: "A support ticket's text.", provider: "fast", model: "small-1", thinking: { effort: "low" }, sandbox: "readonly" });
  });

  it("uses the agent's provider, model, thinking, tools and schema when the node sets none", async () => {
    const fast: AgentRequest[] = [];
    const g = await compileGraph(graph({ with: { agent: "./agents/classifier", prompt: "My printer is on fire", output: { to: "answer" } } }), { providers: [capture("fast", fast), capture("other", [])], cwd: dir });
    expect((await g.run()).status).toBe("completed");
    expect(fast).toHaveLength(1);
    expect(fast[0]).toMatchObject({ model: "small-1", modelSource: "node", thinking: { effort: "low" }, schema: { required: ["label"] } });
    expect(fast[0]!.tools.map((t) => t.name)).toContain("defaults_tool");
  });

  it("lets node settings override each default", async () => {
    const other: AgentRequest[] = [];
    const g = await compileGraph(graph({
      provider: "other", model: "big-2",
      with: { agent: "./agents/classifier", prompt: "x", thinking: { effort: "high" }, tools: [], schema: { type: "object" }, output: { to: "answer" } },
    }), { providers: [capture("fast", []), capture("other", other)], cwd: dir });
    expect((await g.run()).status).toBe("completed");
    expect(other[0]).toMatchObject({ model: "big-2", thinking: { effort: "high" }, schema: { type: "object" } });
    expect(other[0]!.tools.map((t) => t.name)).not.toContain("defaults_tool");
  });

  it("validates the output against the agent's schema", async () => {
    const bad = createScriptedProvider("fast", () => ({ output: { nope: true }, stopReason: "done" }));
    const g = await compileGraph(graph({ with: { agent: "./agents/classifier", prompt: "x", output: { to: "answer" } } }), { providers: [bad], cwd: dir });
    expect((await g.run()).status).toBe("error");
  });

  it("lint: a node must run under the agent's sandbox", async () => {
    const codes = async (node: Record<string, unknown>, extra = {}) =>
      (await preflightGraphAgents(graph(node, extra), { cwd: dir })).diagnostics.map((d) => [d.code, d.severity]);
    const use = { with: { agent: "./agents/classifier", prompt: "x" } };
    const providers = { providers: { fast: { kind: "plugin" } } };
    expect(await codes(use, providers)).toEqual([["AGENT_SANDBOX_REQUIRED", "error"]]);
    expect(await codes({ ...use, sandbox: "wide" }, providers)).toEqual([["AGENT_SANDBOX_REQUIRED", "error"]]);
    expect(await codes({ ...use, sandbox: "readonly" }, providers)).toEqual([]);
  });

  it("lint: warns when the agent's default provider is not declared", async () => {
    const result = await preflightGraphAgents(graph({ sandbox: "readonly", with: { agent: "./agents/classifier", prompt: "x" } }, { providers: { other: { kind: "plugin" } } }), { cwd: dir });
    expect(result.diagnostics).toEqual([expect.objectContaining({ code: "AGENT_PROVIDER_UNKNOWN", severity: "warning", path: "nodes.n" })]);
    expect(result.ok).toBe(true);
  });
});
