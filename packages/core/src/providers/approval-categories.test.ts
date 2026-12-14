import { describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { GraphSpecSchema, type GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "../compiler.js";
import { validateSpec } from "../loader.js";
import { defineProvider, type ProviderCapabilities } from "./types.js";

function graph(node: Record<string, unknown>, extra: Record<string, unknown> = {}): GraphSpec {
  const { with: withBlock, ...rest } = node as { with?: Record<string, unknown> };
  return GraphSpecSchema.parse({
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "approval-categories" },
    state: { channels: { answer: { type: "object" } } },
    ...extra,
    nodes: [{ id: "agent", type: "agent", provider: "p", ...rest, with: { prompt: "Hi", output: { to: "answer" }, ...withBlock } }],
    edges: [
      { from: "START", to: "agent" },
      { from: "agent", to: "END" },
    ],
    runtime: { checkpoint: { enabled: false } },
  });
}

const approval = (spec: GraphSpec) => validateSpec(spec).filter((d) => d.code === "APPROVAL_UNSUPPORTED");
const claude = { providers: { p: { kind: "claude" } } };
const cursor = { providers: { p: { kind: "cursor" } } };
const langchain = { providers: { p: { kind: "langchain", vendor: "openai", model: "gpt-4o-mini" } } };
const builtins = (...names: string[]) => ({ with: { tools: [{ builtin: names }] } });

describe("APPROVAL_UNSUPPORTED for approval policies (lint)", () => {
  it("accepts a Claude node whose listed builtins the policy does not touch", () => {
    expect(approval(graph({ ...builtins("Read"), approvals: { network: "ask" } }, claude))).toEqual([]);
    expect(approval(graph({ ...builtins("Read", "Grep"), approvals: { shell: "deny", write: "ask" } }, claude))).toEqual([]);
    // Neutral builtins never need an approval.
    expect(approval(graph({ ...builtins("TodoWrite"), approvals: "ask" }, claude))).toEqual([]);
  });

  it("refuses a Claude node when a listed builtin's category asks or refuses", () => {
    const asked = approval(graph({ ...builtins("Bash", "Read"), approvals: { shell: "ask" } }, claude));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ severity: "error", path: "nodes.agent.approvals" });
    expect(asked[0]!.message).toContain('Agent node "agent" asks for tool approval (approvals shell: ask)');
    expect(asked[0]!.message).toContain('provider "p" runs its native tools Bash (shell) without');
    expect(asked[0]!.message).not.toContain("Read");
    expect(asked[0]!.message).toContain("Remove those builtins from the node");
    expect(asked[0]!.message).not.toContain("provider: claude");
    // deny is refused too: it is not enforced by dropping the builtin.
    expect(approval(graph({ ...builtins("Write"), approvals: { write: "deny" } }, claude))[0]!.message).toContain("Write (write)");
    // A builtin flowgraph cannot class could belong to the restricted category.
    expect(approval(graph({ ...builtins("Teleport"), approvals: { network: "ask" } }, claude))[0]!.message).toContain("Teleport (unknown category)");
  });

  it("refuses any category that asks or refuses on a provider whose own tools always run", () => {
    for (const approvals of [{ computer: "ask" }, { mcp: "deny" }, "ask", { shell: "ask" }]) {
      const diags = approval(graph({ approvals, with: { tools: [{ function: "lookup" }] } }, cursor));
      expect(diags).toHaveLength(1);
      expect(diags[0]!.message).toContain("always runs its own tools");
      expect(diags[0]!.message).toContain("approvals ");
      expect(diags[0]!.message).toContain("langchain");
    }
    const cli = approval(graph({ approvals: { delegate: "ask" } }, { providers: { p: { kind: "cli", vendor: "claude" } } }));
    expect(cli).toHaveLength(1);
    expect(cli[0]!.message).toContain("(local CLI)");
    expect(approval(graph({ approvals: { shell: "allow" } }, cursor))).toEqual([]);
    const bypass = approval(graph({ approvals: { network: "ask" } }, { providers: { p: { kind: "claude", permissionMode: "bypassPermissions" } } }));
    expect(bypass[0]!.message).toContain("permissionMode: bypassPermissions");
  });

  it("refuses a graph default the provider cannot enforce, at config.defaults.approvals", () => {
    const diags = approval(graph({}, { ...cursor, config: { defaults: { approvals: { write: "ask" } } } }));
    expect(diags).toHaveLength(1);
    expect(diags[0]!.path).toBe("config.defaults.approvals");
    expect(approval(graph({ ...builtins("Edit") }, { ...claude, config: { defaults: { approvals: { write: "ask" } } } }))).toHaveLength(1);
  });

  it("keeps the legacy wording and path for with.permission: ask", () => {
    const diags = approval(graph({ ...builtins("Bash"), approvals: { shell: "ask" }, with: { tools: [{ builtin: ["Bash"] }], permission: "ask" } }, claude));
    expect(diags[0]).toMatchObject({ path: "nodes.agent.with.permission" });
    expect(diags[0]!.message).toContain("(with.permission: ask)");
  });

  it("accepts every category on a provider that routes every tool through flowgraph", () => {
    for (const approvals of ["ask", "deny", { shell: "ask", computer: "deny", mcp: "ask" }]) {
      expect(approval(graph({ approvals, ...builtins("Bash", "Read") }, langchain))).toEqual([]);
    }
  });

  it("says nothing when the node refuses every tool call (permission: deny)", () => {
    expect(approval(graph({ approvals: "ask", with: { permission: "deny" } }, cursor))).toEqual([]);
  });
});

describe("approvals on a node that is not an agent", () => {
  it("is a lint error; an agent inside a map body may set it", () => {
    const spec = GraphSpecSchema.parse({
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "approvals-placement" },
      state: { channels: { items: { type: "array" } } },
      nodes: [
        { id: "f", type: "function", approvals: "ask", with: { fn: "noop" } },
        { id: "m", type: "map", with: { over: "{{ state.items }}", node: { type: "agent", provider: "mock", approvals: { shell: "ask" }, with: { prompt: "x" } } } },
      ],
      edges: [
        { from: "START", to: "f" },
        { from: "f", to: "m" },
        { from: "m", to: "END" },
      ],
    });
    const diags = validateSpec(spec).filter((d) => d.code === "APPROVALS_UNSUPPORTED");
    expect(diags).toHaveLength(1);
    expect(diags[0]).toMatchObject({ severity: "error", path: "nodes.f.approvals" });
    expect(diags[0]!.message).toContain("apply only to agent nodes");
  });
});

/** A provider shaped like the Claude adapter: builtins it runs itself, outside checkToolCall. */
function nativeProvider(caps: Partial<ProviderCapabilities> = {}) {
  let calls = 0;
  const provider = defineProvider({
    name: "p",
    capabilities: { toolCalling: true, structuredOutput: true, streaming: false, path: "sdk", nativeToolGating: false, ...caps },
    async run() {
      calls++;
      return { output: { text: "ok" }, stopReason: "done" };
    },
  });
  return { provider, calls: () => calls };
}

describe("APPROVAL_UNSUPPORTED for approval policies (compile and run)", () => {
  it("compile refuses the host's runConfig.approvals when it reaches a native builtin", async () => {
    const { provider } = nativeProvider();
    const spec = graph(builtins("Bash"));
    await expect(compileGraph(spec, { providers: [provider], runConfig: { approvals: { read: "ask" } } })).resolves.toBeDefined();
    await expect(compileGraph(spec, { providers: [provider], runConfig: { approvals: { shell: "ask" } } })).rejects.toThrow(/approvals shell: ask/);
  });

  it("a native adapter that stops a category itself (approvals.categories) is accepted for it", async () => {
    const { provider } = nativeProvider({ approvals: { categories: ["shell"] } });
    await expect(compileGraph(graph({ ...builtins("Bash"), approvals: { shell: "ask" } }), { providers: [provider] })).resolves.toBeDefined();
    await expect(compileGraph(graph({ ...builtins("Bash", "Edit"), approvals: { shell: "ask", write: "ask" } }), { providers: [provider] })).rejects.toThrow(/Edit \(write\)/);
  });

  it("the agent node refuses before calling the provider when only the run sees the native tools", async () => {
    // The builtins come from an AGENT.md, which lint does not read.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fg-approval-cat-"));
    await fs.mkdir(path.join(dir, "agents", "shell"), { recursive: true });
    await fs.writeFile(path.join(dir, "agents", "shell", "AGENT.md"), "---\nname: shell\ntools: [{ builtin: [Bash] }]\n---\nYou run commands.\n");
    try {
      const { provider, calls } = nativeProvider();
      const compiled = await compileGraph(graph({ approvals: { shell: "ask" }, with: { agent: "./agents/shell" } }), { providers: [provider], cwd: dir });
      const r = await compiled.run({ input: {} });
      expect(r.status).toBe("error");
      expect((r.error as { code?: unknown } | undefined)?.code).toBe("APPROVAL_UNSUPPORTED");
      expect(r.error?.message).toMatch(/approvals shell: ask.*native tools Bash \(shell\)/);
      expect(calls()).toBe(0);

      const other = await compileGraph(graph({ approvals: { network: "ask" }, with: { agent: "./agents/shell" } }), { providers: [provider], cwd: dir });
      expect((await other.run({ input: {} })).status).toBe("completed");
      expect(calls()).toBe(1);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
