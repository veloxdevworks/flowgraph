import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { compileGraph } from "../compiler.js";
import { validateSpec } from "../loader.js";
import { createScriptedProvider } from "../providers/index.js";
import type { AgentRequest, ProviderRunContext } from "../providers/types.js";
import type { GraphSpec } from "@flowgraph/spec";
import {
  availableScopes,
  createInMemoryMemoryBackend,
  defaultMemoryPolicy,
  memoryAccessOf,
  scopeOfTuple,
  tupleForScope,
  AGENT_SCOPE_PROJECT,
  type MemoryIdentity,
} from "./index.js";

const identity: MemoryIdentity = { org: "acme", project: "github.com/acme/ops", user: "dev@acme.test" };
let dir = "";

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-agent-mem-"));
  await fs.mkdir(path.join(dir, "agents", "triager"), { recursive: true });
  await fs.writeFile(
    path.join(dir, "agents", "triager", "AGENT.md"),
    [
      "---",
      "name: triager",
      "memory:",
      "  recall:",
      "    - { id: lessons, scopes: [agent], prefix: lesson/ }",
      "  agentWrites: { scopes: [agent, graph], keyPrefix: lesson/, forget: true }",
      "  tools: { search: { scopes: [agent, graph] } }",
      "---",
      "You triage alerts. {{ memory.lessons }}",
    ].join("\n"),
  );
});

afterAll(async () => {
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

describe("agent scope tuples", () => {
  const binding = { org: "acme", project: "p", graph: "g", user: "", agent: "triager" };

  it("is org-wide and keyed by the agent name", () => {
    const t = tupleForScope(binding, "agent");
    expect(t).toEqual({ org: "acme", project: AGENT_SCOPE_PROJECT, graph: "triager", usr: "", subjectType: "", subjectKey: "" });
    expect(scopeOfTuple(t)).toBe("agent");
    // A different project or graph using the same agent reaches the same rows.
    expect(tupleForScope({ ...binding, project: "other", graph: "h" }, "agent")).toEqual(t);
  });

  it("exists only for a handle bound to an agent with a usable name", () => {
    expect(availableScopes({ ...binding, agent: undefined }, ["graph", "agent"])).toEqual(["graph"]);
    expect(() => tupleForScope({ ...binding, agent: undefined }, "agent")).toThrow(/MEMORY_SCOPE_UNAVAILABLE/);
    expect(() => tupleForScope({ ...binding, agent: "has space" }, "agent")).toThrow(/MEMORY_SCOPE_UNAVAILABLE/);
  });
});

describe("sandbox memory access", () => {
  it("allows run memory only unless the profile lists scopes, and every profile in the stack applies", () => {
    expect(memoryAccessOf([])).toBeUndefined();
    const none = memoryAccessOf([{ label: "a" }])!;
    expect([...none.read]).toEqual(["run"]);
    expect([...none.write]).toEqual(["run"]);
    const two = memoryAccessOf([
      { label: "outer", memory: { read: ["graph", "agent", "org"], write: ["graph"] } },
      { label: "inner", memory: { read: ["graph", "org"], write: ["graph", "org"] } },
    ])!;
    expect([...two.read].sort()).toEqual(["graph", "org", "run"]);
    expect([...two.write].sort()).toEqual(["graph", "run"]);
  });
});

function recorder(act?: (req: AgentRequest, ctx: ProviderRunContext) => Promise<unknown>) {
  const calls: AgentRequest[] = [];
  const provider = createScriptedProvider("rec", async (req, ctx) => {
    calls.push(req);
    const out = act ? await act(req, ctx) : { ok: true };
    return { output: out ?? { ok: true }, stopReason: "done" };
  });
  return { calls, provider };
}

function graph(name: string, agentWith: Record<string, unknown>, extra: Record<string, unknown> = {}): GraphSpec {
  return {
    metadata: { name },
    state: { channels: { answer: { type: "object" } } },
    nodes: [{ id: "triage", type: "agent", provider: "rec", with: { output: { to: "answer" }, prompt: "go", ...agentWith }, ...extra }],
    edges: [
      { from: "START", to: "triage" },
      { from: "triage", to: "END" },
    ],
    runtime: { checkpoint: { enabled: false }, memory: {} },
  } as unknown as GraphSpec;
}

describe("agent memory through an agent definition", () => {
  it("uses AGENT.md memory defaults, writes agent scope, and another flow using the agent recalls it", async () => {
    const backend = createInMemoryMemoryBackend();
    const results: unknown[] = [];
    const first = recorder(async (_req, ctx) => {
      results.push(await ctx.invokeTool("remember", { scope: "agent", key: "db-pool", value: "Raise the pool before restarting" }));
      results.push(await ctx.invokeTool("remember", { scope: "agent", key: "stale", value: "old" }));
      results.push(await ctx.invokeTool("forget", { scope: "agent", key: "stale" }));
      results.push(await ctx.invokeTool("search_memory", { prefix: "lesson/" }));
      return { ok: true };
    });
    const c1 = await compileGraph(graph("flow-one", { agent: "./agents/triager" }), {
      cwd: dir,
      providers: [first.provider],
      memory: { backend, identity },
    });
    const writes: string[] = [];
    c1.events.subscribe((e) => {
      if (e.type === "memory.write") writes.push(`${(e.data as { scope: string }).scope}:${(e.data as { op: string }).op}`);
    });
    const r1 = await c1.run({});
    expect(r1.status).toBe("completed");
    expect(first.calls[0]!.tools.map((t) => t.name).sort()).toEqual(["forget", "remember", "search_memory"]);
    expect(results[0]).toMatchObject({ ok: true, scope: "agent", key: "lesson/db-pool" });
    expect(results[2]).toMatchObject({ ok: true, deleted: true });
    expect((results[3] as { items: Array<{ key: string; scope: string }> }).items).toEqual([
      expect.objectContaining({ key: "lesson/db-pool", scope: "agent" }),
    ]);
    expect(writes).toEqual(["agent:put", "agent:put", "agent:delete"]);
    const stored = await backend.get(tupleForScope({ org: "acme", project: "", graph: "", user: "", agent: "triager" }, "agent"), "lesson/db-pool");
    expect(stored?.value).toBe("Raise the pool before restarting");

    // A different flow (and project) that uses the same agent sees it in recall.
    const second = recorder();
    const c2 = await compileGraph(graph("flow-two", { agent: "./agents/triager" }), {
      cwd: dir,
      providers: [second.provider],
      memory: { backend, identity: { ...identity, project: "github.com/acme/other" } },
    });
    expect((await c2.run({})).status).toBe("completed");
    expect(second.calls[0]!.system).toContain("Raise the pool before restarting");
  });

  it("a node's own with.memory replaces the definition's fields", async () => {
    const backend = createInMemoryMemoryBackend();
    const { calls, provider } = recorder();
    const c = await compileGraph(graph("flow-three", { agent: "./agents/triager", memory: { agentWrites: { scopes: ["graph"] } } }), {
      cwd: dir,
      providers: [provider],
      memory: { backend, identity },
    });
    expect((await c.run({})).status).toBe("completed");
    const remember = calls[0]!.tools.find((t) => t.name === "remember")!;
    expect((remember.schema as { properties: { scope: { enum: string[] } } }).properties.scope.enum).toEqual(["graph"]);
    expect(calls[0]!.tools.map((t) => t.name)).not.toContain("forget");
    expect(calls[0]!.tools.map((t) => t.name)).toContain("search_memory");
  });

  it("a sandboxed agent may only use the memory its profile lists", async () => {
    const backend = createInMemoryMemoryBackend();
    const results: unknown[] = [];
    const { provider } = recorder(async (_req, ctx) => {
      results.push(await ctx.invokeTool("remember", { scope: "graph", key: "a", value: 1 }));
      results.push(await ctx.invokeTool("remember", { scope: "agent", key: "b", value: 2 }));
      return { ok: true };
    });
    (provider as unknown as { capabilities: Record<string, unknown> }).capabilities["sandboxProfiles"] = true;
    const spec = graph(
      "flow-sandboxed",
      { memory: { agentWrites: { scopes: ["graph", "agent"] } }, agent: "./agents/triager" },
      { sandbox: { read: ["."], memory: { read: ["graph", "agent"], write: ["graph"] } } },
    );
    const c = await compileGraph(spec, { cwd: dir, providers: [provider], memory: { backend, identity } });
    const r = await c.run({});
    expect(r.status).toBe("completed");
    expect(results[0]).toMatchObject({ ok: true, scope: "graph" });
    expect(results[1]).toMatchObject({ ok: false, error: "MEMORY_SCOPE_FORBIDDEN" });
  });
});

describe("memory lint for phase 3", () => {
  const codes = (spec: GraphSpec) => validateSpec(spec).map((d) => `${d.severity}:${d.code}`);

  it("warns on user scope and rejects agent scope without an agent definition", () => {
    expect(codes(graph("g", { memory: { agentWrites: { scopes: ["user"] } } }))).toContain("warning:MEMORY_USER_SCOPE_DEPRECATED");
    expect(codes(graph("g", { memory: { recall: [{ id: "a", scopes: ["agent"] }] } }))).toContain("error:MEMORY_SCOPE_UNAVAILABLE");
    expect(codes(graph("g", { agent: "./agents/triager", memory: { recall: [{ id: "a", scopes: ["agent"] }] } }))).not.toContain(
      "error:MEMORY_SCOPE_UNAVAILABLE",
    );
  });
});

void defaultMemoryPolicy;
