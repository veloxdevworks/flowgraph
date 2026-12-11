import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "../compiler.js";
import { contractErrors } from "@flowgraph/spec";
import { DryRun, loadDryRunFixture, parseDryRunFixture } from "./dry-run.js";
import { stubFromSchema } from "./schema-stub.js";
import { defineProvider } from "./types.js";

const planSchema = {
  type: "object",
  required: ["title", "steps", "meta"],
  properties: {
    title: { type: "string", minLength: 3 },
    steps: {
      type: "array",
      minItems: 2,
      items: {
        type: "object",
        required: ["id", "owner", "due"],
        properties: {
          id: { type: "string" },
          owner: { type: "object", required: ["name", "email"], properties: { name: { type: "string" }, email: { type: "string", format: "email" } } },
          due: { type: "string", format: "date" },
          points: { type: "integer", minimum: 1, maximum: 8 },
        },
      },
    },
    meta: { $ref: "#/definitions/meta" },
    status: { type: ["string", "null"], enum: ["draft", "final"] },
  },
  definitions: {
    meta: { type: "object", required: ["tags", "risk"], properties: { tags: { type: "array", items: { type: "string" } }, risk: { anyOf: [{ type: "null" }, { type: "number", exclusiveMinimum: 0 }] } } },
  },
};

describe("stubFromSchema", () => {
  it("fills nested required fields so the stub validates", () => {
    const out = stubFromSchema(planSchema, { text: "plan the release" }) as Record<string, unknown>;
    expect(contractErrors(out, planSchema)).toBeUndefined();
    const steps = out["steps"] as Array<Record<string, unknown>>;
    expect(steps).toHaveLength(2);
    expect((steps[0]!["owner"] as Record<string, unknown>)["email"]).toBe("stub@example.com");
    expect(steps[0]!["points"]).toBe(1);
    expect(out["status"]).toBe("draft");
  });

  it("keeps the mock's top-level behavior for loose schemas", () => {
    const out = stubFromSchema(
      { type: "object", properties: { answer: { type: "string" }, sources: { type: "array" }, extra: { type: "object" } } },
      { text: "hello", toolResults: { search: { hits: 1 } } },
    );
    expect(out).toEqual({ answer: "hello", sources: [{ hits: 1 }], extra: { search: { hits: 1 } } });
  });
});

describe("parseDryRunFixture", () => {
  it("accepts outputs and gate answers", () => {
    expect(parseDryRunFixture({ nodes: { a: { output: 1 }, b: { outputs: [1, 2] } }, gates: { g: { answer: true } } })).toBeTruthy();
  });

  it("names the bad entry", () => {
    expect(() => parseDryRunFixture({ nodes: { a: { output: 1, outputs: [1] } } })).toThrow(/nodes\.a needs exactly one/);
    expect(() => parseDryRunFixture({ gates: { g: 5 } })).toThrow(/gates\.g must be a mapping/);
    expect(() => parseDryRunFixture({ node: {} })).toThrow(/unknown key "node"/);
    expect(() => parseDryRunFixture({ gates: { g: { answers: [] } } })).toThrow(/nonempty list/);
  });

  it("reads a YAML file", () => {
    const dir = mkdtempSync(join(tmpdir(), "fg-dry-"));
    const file = join(dir, "fixture.yaml");
    writeFileSync(file, "nodes:\n  plan:\n    output: { title: Plan }\ngates:\n  approve:\n    answer: true\n");
    expect(loadDryRunFixture(file)).toEqual({ nodes: { plan: { output: { title: "Plan" } } }, gates: { approve: { answer: true } } });
  });
});

function graph(): GraphSpec {
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "dry" },
    providers: {
      opus: { kind: "claude", model: "claude-opus-4-1" },
      sonnet: { kind: "claude", model: "claude-sonnet-4-5" },
    },
    state: { channels: { planOut: { type: "object" }, reviewOut: { type: "object" }, gate: { type: "object" } } },
    nodes: [
      { id: "plan", type: "agent", provider: "opus", with: { prompt: "plan", schema: planSchema, thinking: { effort: "high" }, output: { to: "planOut" } } },
      { id: "approve", type: "hitl", with: { mode: "approve", message: "ok?", output: { to: "gate" } } },
      { id: "review", type: "agent", provider: "sonnet", with: { prompt: "review", schema: { type: "object", required: ["verdict"], properties: { verdict: { type: "string" } } }, output: { to: "reviewOut" } } },
    ],
    edges: [
      { from: "START", to: "plan" },
      { from: "plan", to: "approve" },
      { from: "approve", to: "review" },
      { from: "review", to: "END" },
    ],
    runtime: { checkpoint: { enabled: true, backend: "memory" } },
  } as unknown as GraphSpec;
}

const step = (id: string) => ({ id, owner: { name: "Ana", email: "ana@example.com" }, due: "2027-01-04" });

describe("compileGraph({ dryRun })", () => {
  it("answers every provider alias with the stand-in, ignores thinking and stubs nested schemas", async () => {
    const compiled = await compileGraph(graph(), { dryRun: true });
    const r1 = await compiled.run({ threadId: "dry-1", onInterrupt: "fail" });
    expect(r1.status).toBe("interrupted");
    expect(contractErrors(r1.state["planOut"], planSchema)).toBeUndefined();
    const r2 = await compiled.resume({ threadId: "dry-1", resume: { approved: true }, onInterrupt: "fail" });
    expect(r2.status).toBe("completed");
  });

  it("uses the stand-in instead of the host's and imported providers", async () => {
    let realCalls = 0;
    const real = defineProvider({
      name: "opus",
      capabilities: { toolCalling: true, structuredOutput: true, streaming: false },
      run: async () => {
        realCalls++;
        return { output: {}, messages: [], steps: [], stopReason: "done" };
      },
    });
    const compiled = await compileGraph(graph(), { dryRun: true, providers: [real] });
    await compiled.run({ threadId: "dry-2", onInterrupt: "fail" });
    expect(realCalls).toBe(0);
  });

  it("scripts node outputs and answers gates from the fixture", async () => {
    const dryRun = new DryRun({
      fixture: {
        nodes: { review: { outputs: [{ verdict: "approve" }] }, plan: { output: { title: "Real plan", steps: [step("s1"), step("s2")], meta: { tags: [], risk: null } } } },
        gates: { approve: { answer: { approved: true } } },
      },
    });
    const events: string[] = [];
    const compiled = await compileGraph(graph(), { dryRun, sinks: [(e) => { events.push(e.type); }] });
    const r = await compiled.run({ threadId: "dry-3", onInterrupt: "fail" });
    expect(r.status).toBe("completed");
    expect((r.state["planOut"] as { title: string }).title).toBe("Real plan");
    expect(r.state["reviewOut"]).toEqual({ verdict: "approve" });
    expect((r.state["gate"] as { approved: boolean }).approved).toBe(true);
    expect(events).not.toContain("interrupt.raised");
    expect(events).toContain("interrupt.resumed");
  });

  it("stops at a gate the fixture does not answer", async () => {
    const compiled = await compileGraph(graph(), { dryRun: { fixture: { nodes: {} } } });
    const r = await compiled.run({ threadId: "dry-4", onInterrupt: "fail" });
    expect(r.status).toBe("interrupted");
  });

  it("checks a fixture output against the node's schema", async () => {
    const compiled = await compileGraph(graph(), { dryRun: { fixture: { nodes: { plan: { output: { title: 1 } } } } } });
    const r = await compiled.run({ threadId: "dry-5", onInterrupt: "fail" });
    expect(r.status).toBe("error");
    expect(String(r.error?.message)).toMatch(/does not match schema/);
  });

  it("without dryRun, an alias with no provider still fails", async () => {
    const compiled = await compileGraph(graph(), {});
    const r = await compiled.run({ threadId: "dry-6", onInterrupt: "fail" });
    expect(r.status).toBe("error");
    expect(String(r.error?.message)).toMatch(/not registered/);
  });

  it("carries the dry run into subgraphs", async () => {
    const child = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "child" },
      state: { channels: { childOut: { type: "object" } } },
      nodes: [{ id: "inner", type: "agent", provider: "haiku", with: { prompt: "x", schema: planSchema, output: { to: "childOut" } } }],
      edges: [{ from: "START", to: "inner" }, { from: "inner", to: "END" }],
    };
    const parent = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "parent" },
      nodes: [{ id: "sub", type: "subgraph", spec: child }],
      edges: [{ from: "START", to: "sub" }, { from: "sub", to: "END" }],
      runtime: { checkpoint: { enabled: true, backend: "memory" } },
    } as unknown as GraphSpec;
    const dryRun = new DryRun({ fixture: { nodes: { inner: { output: { title: "From fixture", steps: [step("a"), step("b")], meta: { tags: [], risk: 1 } } } } } });
    const seen: unknown[] = [];
    const compiled = await compileGraph(parent, { dryRun, sinks: [(e) => { seen.push(e.data); }] });
    const r = await compiled.run({ threadId: "dry-sub", onInterrupt: "fail" });
    expect(r.status).toBe("completed");
    expect(JSON.stringify(seen)).toContain("From fixture");
  });
});

describe("dry run fixtures and stubs (D4)", () => {
  it("gives every stub string its own value from its path", () => {
    const out = stubFromSchema(planSchema, { text: "plan", distinctStrings: true }) as { title: string; steps: Array<{ id: string; owner: { name: string; email: string } }> };
    expect(out.title).toBe("stub:title");
    expect(out.steps.map((s) => s.id)).toEqual(["stub:steps[0].id", "stub:steps[1].id"]);
    expect(out.steps[0]!.owner.email).toBe("stub@example.com");
    expect(contractErrors(out, planSchema)).toBeUndefined();
    // Without the option the mock keeps repeating its text.
    expect((stubFromSchema(planSchema, { text: "plan" }) as { title: string }).title).toBe("plan");
  });

  it("runs a planner's stub plan through map with dependsOn (wave planner)", async () => {
    const waveSchema = {
      type: "object",
      required: ["items"],
      properties: {
        items: {
          type: "array",
          minItems: 2,
          items: { type: "object", required: ["id", "after"], properties: { id: { type: "string" }, after: { type: "array", items: { type: "string" } } } },
        },
      },
    };
    const out = stubFromSchema(waveSchema, { distinctStrings: true }) as { items: Array<{ id: string; after: string[] }> };
    // Reference-like string lists are empty, so they point at nothing that does not exist.
    expect(out.items.map((i) => i.after)).toEqual([[], []]);
    const spec = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "wave-planner" },
      state: { channels: { planned: { type: "object" }, results: { type: "array" } } },
      nodes: [
        { id: "plan", type: "agent", provider: "opus", with: { prompt: "plan", schema: waveSchema, output: { to: "planned" } } },
        {
          id: "wave",
          type: "map",
          with: {
            over: "{{ state.planned.items }}",
            as: "t",
            id: "{{ t.id }}",
            dependsOn: "{{ t.after }}",
            node: { type: "agent", provider: "opus", with: { prompt: "do {{ t.id }}" } },
            collect: { to: "results" },
          },
        },
      ],
      edges: [{ from: "START", to: "plan" }, { from: "plan", to: "wave" }, { from: "wave", to: "END" }],
      runtime: { checkpoint: { enabled: true, backend: "memory" } },
    } as unknown as GraphSpec;
    const r = await (await compileGraph(spec, { dryRun: true })).run({ threadId: "dry-wave-planner", onInterrupt: "fail" });
    expect(r.status).toBe("completed");
    expect(r.state["results"]).toHaveLength(2);
  });

  it("keeps the schema's minItems for plain string lists", () => {
    const out = stubFromSchema({ type: "object", required: ["tags"], properties: { tags: { type: "array", minItems: 2, items: { type: "string" } } } }, { distinctStrings: true });
    expect(out).toEqual({ tags: ["stub:tags[0]", "stub:tags[1]"] });
  });

  it("still fails validation when a fixture value has the wrong type", async () => {
    const compiled = await compileGraph(graph(), {
      dryRun: { fixture: { nodes: { plan: { output: { title: 42 } } }, gates: { approve: { answer: { approved: true } } } } },
    });
    const r = await compiled.run({ threadId: "dry-wrong-type", onInterrupt: "fail" });
    expect(r.status).toBe("error");
  });

  it("deep-merges a partial fixture output over the schema stub", async () => {
    const compiled = await compileGraph(graph(), {
      dryRun: {
        fixture: {
          nodes: { plan: { output: { title: "Only the title", meta: { risk: 2 } } } },
          gates: { approve: { answer: { approved: true } } },
        },
      },
    });
    const r = await compiled.run({ threadId: "dry-merge", onInterrupt: "fail" });
    expect(r.status).toBe("completed");
    const plan = r.state["planOut"] as { title: string; steps: unknown[]; meta: { tags: unknown[]; risk: number } };
    expect(plan.title).toBe("Only the title");
    expect(plan.steps).toHaveLength(2);
    expect(plan.meta).toEqual({ tags: [], risk: 2 });
    expect(contractErrors(plan, planSchema)).toBeUndefined();
  });

  it("keys map items by with.id, ahead of their index", async () => {
    const spec = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "waves" },
      state: { channels: { tasks: { type: "array" }, results: { type: "array" } } },
      nodes: [
        {
          id: "wave",
          type: "map",
          with: {
            over: "{{ state.tasks }}",
            as: "t",
            id: "{{ t.name }}",
            dependsOn: "{{ t.after }}",
            node: { type: "agent", provider: "opus", with: { prompt: "research {{ t.name }}", schema: { type: "object", required: ["summary"], properties: { summary: { type: "string" } } } } },
            collect: { to: "results" },
          },
        },
      ],
      edges: [{ from: "START", to: "wave" }, { from: "wave", to: "END" }],
      runtime: { checkpoint: { enabled: true, backend: "memory" } },
    } as unknown as GraphSpec;
    const compiled = await compileGraph(spec, {
      dryRun: { fixture: { nodes: { "wave[billing]": { output: { summary: "by id" } }, "wave[1]": { output: { summary: "by index" } }, "wave[0]": { output: { summary: "first" } } } } },
    });
    const tasks = [{ name: "auth" }, { name: "billing", after: "auth" }];
    const r = await compiled.run({ threadId: "dry-map", onInterrupt: "fail", input: { tasks } });
    expect(r.status).toBe("completed");
    expect(r.state["results"]).toEqual([{ summary: "first" }, { summary: "by id" }]);
  });
});

describe("dry run map keys", () => {
  it("keys a map item by a numeric id as its string form", async () => {
    const spec = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "numeric-keys" },
      state: { channels: { tasks: { type: "array" }, results: { type: "array" } } },
      nodes: [{
        id: "wave", type: "map",
        with: { over: "{{ state.tasks }}", as: "t", id: "{{ t.n }}", node: { type: "agent", provider: "opus", with: { prompt: "x", schema: { type: "object", required: ["s"], properties: { s: { type: "string" } } } } }, collect: { to: "results" } },
      }],
      edges: [{ from: "START", to: "wave" }, { from: "wave", to: "END" }],
      runtime: { checkpoint: { enabled: true, backend: "memory" } },
    } as unknown as GraphSpec;
    const compiled = await compileGraph(spec, { dryRun: { fixture: { nodes: { "wave[7]": { output: { s: "seven" } } } } } });
    const r = await compiled.run({ threadId: "dry-numeric", onInterrupt: "fail", input: { tasks: [{ n: 3 }, { n: 7 }] } });
    expect(r.status).toBe("completed");
    expect((r.state["results"] as Array<{ s: string }>)[1]).toEqual({ s: "seven" });
  });
});

describe("dry run MCP (D1)", () => {
  const mcpGraph = () => ({
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "mcp-dry" },
    mcpServers: { jira: { command: "does-not-exist-jira-mcp" } },
    state: { channels: { out: { type: "object" } } },
    nodes: [
      { id: "triage", type: "agent", provider: "opus", with: { prompt: "triage", tools: [{ mcp: "jira", tools: ["search", "get_issue"] }], output: { to: "out" } } },
    ],
    edges: [{ from: "START", to: "triage" }, { from: "triage", to: "END" }],
    runtime: { checkpoint: { enabled: true, backend: "memory" } },
  }) as unknown as GraphSpec;

  it("runs a type: mcp node and an MCP agent inside a subgraph file with no MCP hub", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fg-dry-mcp-"));
    writeFileSync(join(dir, "child.graph.yaml"), [
      "apiVersion: flowgraph/v1",
      "kind: Graph",
      "metadata: { name: child }",
      "nodes: [{ id: inner, type: agent, provider: opus, with: { prompt: x, tools: [{ mcp: jira, tools: [search] }] } }]",
      "edges: [{ from: START, to: inner }, { from: inner, to: END }]",
    ].join("\n"));
    const spec = {
      ...mcpGraph(),
      nodes: [
        { id: "ask", type: "mcp", with: { server: "jira", tool: "search", output: { to: "out" } } },
        { id: "child", type: "subgraph", uses: "./child.graph.yaml" },
      ],
      edges: [{ from: "START", to: "ask" }, { from: "ask", to: "child" }, { from: "child", to: "END" }],
    } as unknown as GraphSpec;
    const r = await (await compileGraph(spec, { dryRun: true, cwd: dir })).run({ threadId: "dry-mcp-node", onInterrupt: "fail" });
    expect(r.error?.message ?? r.status).toBe("completed");
  });

  it("runs an agent that lists MCP tools with no MCP hub", async () => {
    const compiled = await compileGraph(mcpGraph(), { dryRun: true });
    const r = await compiled.run({ threadId: "dry-mcp-1", onInterrupt: "fail" });
    expect(r.status).toBe("completed");
  });

  it("never reaches the host's hub, and offers the stand-in the graph's tool names", async () => {
    let hubCalls = 0;
    const hub = {
      listTools: async () => { hubCalls++; return []; },
      callTool: async () => { hubCalls++; return {}; },
      readResource: async () => { hubCalls++; return {}; },
      close: async () => {},
    };
    let offered: string[] = [];
    const dryRun = new DryRun({});
    const run = dryRun.provider.run.bind(dryRun.provider);
    (dryRun.provider as { run: typeof run }).run = async (req, ctx) => {
      offered = req.tools.map((t) => t.name);
      return run(req, ctx);
    };
    const compiled = await compileGraph(mcpGraph(), { dryRun, mcp: hub });
    const r = await compiled.run({ threadId: "dry-mcp-2", onInterrupt: "fail" });
    expect(r.status).toBe("completed");
    expect(hubCalls).toBe(0);
    expect(offered).toEqual(["jira:search", "jira:get_issue"]);
  });

  it("offers the stand-in MCP tools that come from an AGENT.md's default tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fg-dry-mcp-agent-"));
    mkdirSync(join(dir, "agents", "triager"), { recursive: true });
    writeFileSync(join(dir, "agents", "triager", "AGENT.md"), [
      "---",
      "name: triager",
      "description: Triage tickets",
      "tools:",
      "  - { mcp: jira, tools: [search, get_issue] }",
      "---",
      "Triage the ticket.",
    ].join("\n"));
    let offered: string[] = [];
    const dryRun = new DryRun({});
    const run = dryRun.provider.run.bind(dryRun.provider);
    (dryRun.provider as { run: typeof run }).run = async (req, ctx) => {
      offered = req.tools.map((t) => t.name);
      return run(req, ctx);
    };
    // The graph names no MCP tool itself: only the agent's defaults do.
    const spec = {
      ...mcpGraph(),
      nodes: [{ id: "triage", type: "agent", provider: "opus", with: { agent: "./agents/triager", prompt: "triage", output: { to: "out" } } }],
    } as unknown as GraphSpec;
    const r = await (await compileGraph(spec, { dryRun, cwd: dir })).run({ threadId: "dry-mcp-agent", onInterrupt: "fail" });
    expect(r.error?.message ?? r.status).toBe("completed");
    expect(offered).toEqual(["jira:search", "jira:get_issue"]);
  });
});
