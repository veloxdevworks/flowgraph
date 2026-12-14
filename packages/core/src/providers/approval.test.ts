import { describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { GraphSpecSchema, type GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "../compiler.js";
import { validateSpec } from "../loader.js";
import { defineProvider, type ProviderCapabilities } from "./types.js";
import { registerTool } from "./registry.js";

function graph(withBlock: Record<string, unknown>, extra: Record<string, unknown> = {}, provider = "p"): GraphSpec {
  return GraphSpecSchema.parse({
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "approval-unsupported" },
    state: { channels: { answer: { type: "object" } } },
    ...extra,
    nodes: [{ id: "agent", type: "agent", provider, with: { prompt: "Hi", output: { to: "answer" }, ...withBlock } }],
    edges: [
      { from: "START", to: "agent" },
      { from: "agent", to: "END" },
    ],
    runtime: { checkpoint: { enabled: false }, ...(extra["runtime"] as object | undefined) },
  });
}

const approval = (spec: GraphSpec) => validateSpec(spec).filter((d) => d.code === "APPROVAL_UNSUPPORTED");
const claude = { providers: { p: { kind: "claude" } } };
const cursor = { providers: { p: { kind: "cursor" } } };
const beforeToolCall = (where?: Record<string, string>) => ({
  runtime: { hooks: [{ on: "agent:beforeToolCall", ...(where ? { where } : {}), do: "interrupt", reason: "Approve" }] },
});

describe("APPROVAL_UNSUPPORTED (lint)", () => {
  it("refuses permission ask next to Claude builtins", () => {
    const diags = approval(graph({ tools: [{ builtin: ["Bash", "Grep"] }], permission: "ask" }, claude));
    expect(diags).toHaveLength(1);
    expect(diags[0]).toMatchObject({ severity: "error", path: "nodes.agent.with.permission" });
    expect(diags[0]!.message).toContain('Agent node "agent"');
    expect(diags[0]!.message).toContain("with.permission: ask");
    expect(diags[0]!.message).toContain('provider "p"');
    expect(diags[0]!.message).toContain("Bash, Grep");
    expect(diags[0]!.message).toContain("@flowgraph/tools-fs");
    expect(diags[0]!.message).not.toContain("provider: claude");
  });

  it("refuses an agent:beforeToolCall hook that reaches Claude builtins, and not one scoped elsewhere", () => {
    const tools = { tools: [{ builtin: ["Bash"] }, { function: "lookup" }] };
    const unscoped = approval(graph(tools, { ...claude, ...beforeToolCall() }));
    expect(unscoped).toHaveLength(1);
    expect(unscoped[0]!.message).toContain("an agent:beforeToolCall hook");
    expect(approval(graph(tools, { ...claude, ...beforeToolCall({ tool: "Bash" }) }))).toHaveLength(1);
    expect(approval(graph(tools, { ...claude, ...beforeToolCall({ nodeId: "agent" }) }))).toHaveLength(1);
    // A hook on a flowgraph tool or another node sees every call it asks about.
    expect(approval(graph(tools, { ...claude, ...beforeToolCall({ tool: "lookup" }) }))).toEqual([]);
    expect(approval(graph(tools, { ...claude, ...beforeToolCall({ nodeId: "other" }) }))).toEqual([]);
  });

  it("refuses permission ask next to Cursor builtins", () => {
    const diags = approval(graph({ tools: [{ builtin: ["Read"] }], permission: "ask" }, cursor));
    expect(diags).toHaveLength(1);
    expect(diags[0]!.message).toContain("always runs its own tools");
  });

  it("refuses approval on Cursor whatever tools the node lists, unless a hook is scoped to a flowgraph tool", () => {
    const fn = { tools: [{ function: "lookup" }] };
    const asked = approval(graph({ ...fn, permission: "ask" }, cursor));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ severity: "error", path: "nodes.agent.with.permission" });
    expect(asked[0]!.message).toContain("always runs its own tools (shell, file edits, search)");
    expect(asked[0]!.message).toContain("whatever the node lists");
    expect(asked[0]!.message).toContain("langchain");
    expect(asked[0]!.message).not.toContain("provider: claude");
    expect(asked[0]!.message).not.toContain("(local CLI)");
    expect(approval(graph({ permission: "ask" }, cursor))).toHaveLength(1);
    // An unscoped hook, or one on any other tool, would miss Cursor's own tools.
    const unscoped = approval(graph(fn, { ...cursor, ...beforeToolCall() }));
    expect(unscoped).toHaveLength(1);
    expect(unscoped[0]!.message).toContain("an agent:beforeToolCall hook");
    expect(approval(graph(fn, { ...cursor, ...beforeToolCall({ nodeId: "agent" }) }))).toHaveLength(1);
    expect(approval(graph(fn, { ...cursor, ...beforeToolCall({ tool: "Shell" }) }))).toHaveLength(1);
    // A hook scoped to the node's flowgraph tool sees every call it asks about.
    expect(approval(graph(fn, { ...cursor, ...beforeToolCall({ tool: "lookup" }) }))).toEqual([]);
    expect(approval(graph({ tools: [{ node: "helper" }] }, { ...cursor, ...beforeToolCall({ tool: "helper" }) }))).toEqual([]);
    expect(approval(graph({ tools: [{ mcp: "docs", tools: ["search"] }] }, { ...cursor, ...beforeToolCall({ tool: "docs:search" }) }))).toEqual([]);
    expect(approval(graph({ tools: [{ mcp: "docs" }] }, { ...cursor, ...beforeToolCall({ tool: "docs:search" }) }))).toEqual([]);
    expect(approval(graph(fn, { ...cursor, ...beforeToolCall({ nodeId: "other" }) }))).toEqual([]);
    // Nothing asks for approval.
    expect(approval(graph({ ...fn, permission: "auto" }, cursor))).toEqual([]);
    expect(approval(graph(fn, cursor))).toEqual([]);
  });

  it("refuses approval on Claude whatever tools the node lists when permissionMode skips canUseTool", () => {
    const fn = { tools: [{ function: "lookup" }] };
    const mode = (permissionMode: string) => ({ providers: { p: { kind: "claude", permissionMode } } });
    for (const m of ["bypassPermissions", "acceptEdits"]) {
      const asked = approval(graph({ ...fn, permission: "ask" }, mode(m)));
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({ severity: "error", path: "nodes.agent.with.permission" });
      expect(asked[0]!.message).toContain(`provider "p" sets permissionMode: ${m}`);
      expect(asked[0]!.message).toContain("lets Claude run its own tools without asking");
      expect(asked[0]!.message).toContain("Remove permissionMode from the provider");
      const unscoped = approval(graph(fn, { ...mode(m), ...beforeToolCall() }));
      expect(unscoped).toHaveLength(1);
      expect(unscoped[0]!.message).toContain("an agent:beforeToolCall hook");
      expect(unscoped[0]!.message).toContain(`permissionMode: ${m}`);
      // A hook scoped to the node's flowgraph tool still runs in invokeTool.
      expect(approval(graph(fn, { ...mode(m), ...beforeToolCall({ tool: "lookup" }) }))).toEqual([]);
      // Nothing asks for approval.
      expect(approval(graph(fn, mode(m)))).toEqual([]);
      expect(approval(graph({ tools: [{ builtin: ["Bash"] }] }, mode(m)))).toEqual([]);
    }
    // default is what ask picks, dontAsk denies anything not pre-approved, plan runs no tools.
    for (const m of ["default", "dontAsk", "plan"]) {
      expect(approval(graph({ ...fn, permission: "ask" }, mode(m)))).toEqual([]);
      expect(approval(graph(fn, { ...mode(m), ...beforeToolCall() }))).toEqual([]);
    }
  });

  it("refuses permission ask on a local CLI, best-effort or strict, whatever its tools", () => {
    for (const strict of [false, true]) {
      const cli = { providers: { p: { kind: "cli", vendor: "claude", ...(strict ? { strict } : {}) } } };
      const diags = approval(graph({ permission: "ask" }, cli));
      expect(diags).toHaveLength(1);
      expect(diags[0]!.severity).toBe("error");
      expect(diags[0]!.message).toContain("(local CLI)");
      expect(diags[0]!.message).not.toContain("provider: claude");
      expect(approval(graph({}, { ...cli, ...beforeToolCall({ tool: "Bash" }) }))).toHaveLength(1);
      // The CLI runs function tools too, so a hook scoped to one still misses it.
      expect(approval(graph({ tools: [{ function: "lookup" }] }, { ...cli, ...beforeToolCall({ tool: "lookup" }) }))).toHaveLength(1);
    }
  });

  it("accepts permission ask when every tool goes through flowgraph", () => {
    expect(approval(graph({ tools: [{ function: "lookup" }], permission: "ask" }, claude))).toEqual([]);
    const langchain = { providers: { p: { kind: "langchain", vendor: "openai", model: "gpt-4o-mini" } } };
    expect(approval(graph({ tools: [{ function: "lookup" }], permission: "ask" }, langchain))).toEqual([]);
    expect(approval(graph({ tools: [{ builtin: ["Read"] }], permission: "ask" }, langchain))).toEqual([]);
  });

  it("accepts builtins when nothing asks for approval", () => {
    expect(approval(graph({ tools: [{ builtin: ["Bash"] }] }, claude))).toEqual([]);
    expect(approval(graph({ tools: [{ builtin: ["Bash"] }], permission: "auto" }, cursor))).toEqual([]);
    expect(approval(graph({}, { providers: { p: { kind: "cli", vendor: "codex" } } }))).toEqual([]);
  });

  it("treats a builtin mapped onto a registered flowgraph tool as gated", () => {
    registerTool({ name: "fs_edit", handler: () => ({}) });
    expect(approval(graph({ tools: [{ builtin: ["Edit"] }], permission: "ask" }, claude))).toEqual([]);
    expect(approval(graph({ tools: [{ builtin: ["Edit", "Bash"] }], permission: "ask" }, claude))[0]!.message).toContain("native tools Bash ");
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

describe("APPROVAL_UNSUPPORTED (compile and run)", () => {
  it("compile refuses with the host's default permission and its own hooks", async () => {
    const { provider } = nativeProvider();
    const spec = graph({ tools: [{ builtin: ["Bash"] }] });
    await expect(compileGraph(spec, { providers: [provider] })).resolves.toBeDefined();
    await expect(compileGraph(spec, { providers: [provider], runConfig: { permission: "ask" } })).rejects.toThrow(/APPROVAL|asks for tool approval/);
    await expect(compileGraph(spec, {
      providers: [provider],
      hooks: [{ name: "gate", phase: "agent:beforeToolCall", where: { tool: "Bash" }, handler: () => undefined }],
    })).rejects.toThrow(/an agent:beforeToolCall hook/);
  });

  it("a provider whose own tools always run accepts only a hook scoped to a flowgraph tool", async () => {
    registerTool({ name: "lookup", handler: () => ({}) });
    const { provider, calls } = nativeProvider({ nativeTools: "always" });
    const spec = graph({ tools: [{ function: "lookup" }] });
    const gate = (where?: { tool: string }) => [{ name: "gate", phase: "agent:beforeToolCall" as const, ...(where ? { where } : {}), handler: () => undefined }];
    await expect(compileGraph(spec, { providers: [provider], hooks: gate() })).rejects.toThrow(/always runs its own tools/);
    await expect(compileGraph(spec, { providers: [provider], runConfig: { permission: "ask" } })).rejects.toThrow(/always runs its own tools/);
    const scoped = await compileGraph(spec, { providers: [provider], hooks: gate({ tool: "lookup" }) });
    expect((await scoped.run({ input: {} })).status).toBe("completed");
    expect(calls()).toBe(1);
  });

  it("the agent node refuses before calling the provider when only the run sees the native tools", async () => {
    // The builtins come from an AGENT.md, which lint does not read.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fg-approval-"));
    await fs.mkdir(path.join(dir, "agents", "shell"), { recursive: true });
    await fs.writeFile(path.join(dir, "agents", "shell", "AGENT.md"), "---\nname: shell\ntools: [{ builtin: [Bash] }]\n---\nYou run commands.\n");
    try {
      const { provider, calls } = nativeProvider();
      const compiled = await compileGraph(graph({ agent: "./agents/shell", permission: "ask" }), { providers: [provider], cwd: dir });
      const r = await compiled.run({ input: {} });
      expect(r.status).toBe("error");
      expect(r.error?.message).toMatch(/Agent node "agent" asks for tool approval \(with\.permission: ask\).*native tools Bash/);
      expect((r.error as { code?: unknown } | undefined)?.code).toBe("APPROVAL_UNSUPPORTED");
      expect(calls()).toBe(0);

      // The same node with nothing asking for approval runs.
      const auto = await compileGraph(graph({ agent: "./agents/shell" }), { providers: [provider], cwd: dir });
      expect((await auto.run({ input: {} })).status).toBe("completed");
      expect(calls()).toBe(1);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
