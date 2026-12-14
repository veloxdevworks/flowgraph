import { randomUUID } from "node:crypto";
import { AIMessage } from "@langchain/core/messages";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph, type CompiledGraph } from "./compiler.js";
import { createLangChainProvider, createScriptedProvider, isGraphInterrupt, registerTool, type Hook } from "./index.js";
import type { RunConfig } from "./context.js";
import "./nodes/index.js";

// Approval policies by tool category, end to end: compileGraph with a
// checkpointer, a provider whose tools all go through invokeTool, and
// resume on the same thread.

const ran: string[] = [];
beforeAll(() => {
  registerTool({ name: "apv_exec", category: "shell", handler: (args) => { ran.push(`exec:${String((args as { command?: unknown }).command)}`); return { ok: true }; } });
  registerTool({ name: "apv_read", category: "read", handler: (args) => { ran.push(`read:${String((args as { path?: unknown }).path)}`); return { text: "hi" }; } });
});
beforeEach(() => {
  ran.length = 0;
});

type Call = { tool: string; args: Record<string, unknown> };

/**
 * A provider with its own tool loop and no replay of model turns (like the
 * Claude adapter): every run asks the script again. A tool error goes back
 * to the "model" (recorded in `errors`); an interrupt reaches the node.
 */
function loop(script: (run: number) => Call[]) {
  let runs = 0;
  const errors: string[] = [];
  const provider = createScriptedProvider("loop", async (_req, ctx) => {
    const results: unknown[] = [];
    for (const call of script(runs++)) {
      try {
        results.push(await ctx.invokeTool(call.tool, call.args));
      } catch (err) {
        if (isGraphInterrupt(err)) throw err;
        errors.push(err instanceof Error ? err.message : String(err));
        results.push({ error: String(err) });
      }
    }
    return { output: { results }, stopReason: "done" };
  });
  return { provider, errors, runs: () => runs };
}

function graph(node: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): GraphSpec {
  return {
    metadata: { name: "agent-approvals" },
    state: { channels: { out: { type: "object" } } },
    ...extra,
    nodes: [{
      id: "agent",
      type: "agent",
      provider: "loop",
      ...node,
      with: { prompt: "go", tools: [{ function: "apv_exec" }, { function: "apv_read" }], output: { to: "out" }, ...(node["with"] as object | undefined) },
    }],
    edges: [
      { from: "START", to: "agent" },
      { from: "agent", to: "END" },
    ],
    runtime: { checkpoint: { enabled: true, backend: "memory" } },
  } as unknown as GraphSpec;
}

async function start(spec: GraphSpec, provider: ReturnType<typeof loop>["provider"], opts: { runConfig?: RunConfig; hooks?: Hook[] } = {}) {
  const compiled = await compileGraph(spec, { providers: [provider], ...opts });
  const threadId = `apv-${randomUUID()}`;
  const first = await compiled.run({ input: {}, threadId, onInterrupt: "fail" });
  return { compiled, threadId, first };
}

const resume = (compiled: CompiledGraph, threadId: string, value: unknown) => compiled.resume({ threadId, resume: value, onInterrupt: "fail" });

const exec = (command: string): Call => ({ tool: "apv_exec", args: { command } });
const read = (path: string): Call => ({ tool: "apv_read", args: { path } });

describe("approvals: { shell: ask } on a flowgraph-loop provider", () => {
  it("runs the read tool without asking, suspends the shell call, and runs it once when approved", async () => {
    const model = loop(() => [read("a.txt"), exec("make test")]);
    const { compiled, threadId, first } = await start(graph({ approvals: { shell: "ask" } }), model.provider);
    expect(first.status).toBe("interrupted");
    expect(ran).toEqual(["read:a.txt"]);
    const it0 = first.interrupts![0]!;
    expect(it0.kind).toBe("approval");
    expect((it0.payload as { data: unknown }).data).toMatchObject({
      tool: "apv_exec",
      args: { command: "make test" },
      category: "shell",
      provider: "loop",
      nodeId: "agent",
      callId: "agent#0",
      preview: { command: "make test" },
    });

    const done = await resume(compiled, threadId, true);
    expect(done.status).toBe("completed");
    // The read ran in the first run; its result was replayed, not run again.
    expect(ran).toEqual(["read:a.txt", "exec:make test"]);
    expect(model.errors).toEqual([]);
  });

  it("gives the model a tool error when the reviewer denies, with the reason", async () => {
    const model = loop(() => [exec("rm -rf /")]);
    const { compiled, threadId, first } = await start(graph({ approvals: { shell: "ask" } }), model.provider);
    expect(first.status).toBe("interrupted");
    const done = await resume(compiled, threadId, { approved: false, reason: "never on this box" });
    expect(done.status).toBe("completed");
    expect(ran).toEqual([]);
    expect(model.errors).toEqual(['Tool call "apv_exec" denied by human reviewer. Reason: never on this box']);
  });

  it("refuses a deny category at run time without asking", async () => {
    const model = loop(() => [exec("ls"), read("b")]);
    const { first } = await start(graph({ approvals: { shell: "deny" } }), model.provider);
    expect(first.status).toBe("completed");
    expect(ran).toEqual(["read:b"]);
    expect(model.errors).toEqual(['Tool call "apv_exec" refused: this node\'s approvals deny shell tools.']);
  });

  it("applies config.defaults.approvals and the host's runConfig.approvals, strictest per category", async () => {
    const model = loop(() => [read("c"), exec("ls")]);
    const spec = graph({}, { config: { defaults: { approvals: { shell: "ask" } } } });
    const { compiled, threadId, first } = await start(spec, model.provider, { runConfig: { approvals: { read: "deny" } } });
    expect(first.status).toBe("interrupted");
    expect((first.interrupts![0]!.payload as { data: { tool: string } }).data.tool).toBe("apv_exec");
    expect(model.errors).toEqual(['Tool call "apv_read" refused: this node\'s approvals deny read tools.']);
    expect((await resume(compiled, threadId, true)).status).toBe("completed");
    expect(ran).toEqual(["exec:ls"]);
  });

  it("does not let a node loosen the graph's or the host's policy", async () => {
    for (const [extra, runConfig] of [
      [{ config: { defaults: { approvals: "ask" } } }, undefined],
      [{}, { approvals: { shell: "ask" } }],
    ] as const) {
      const model = loop(() => [exec("ls")]);
      const { first } = await start(graph({ approvals: { shell: "allow" } }, extra), model.provider, runConfig ? { runConfig } : {});
      expect(first.status).toBe("interrupted");
      expect(ran).toEqual([]);
    }
  });

  it("asks again for a second identical call: one approval releases one call", async () => {
    const model = loop(() => [exec("ls"), exec("ls")]);
    const { compiled, threadId, first } = await start(graph({ approvals: { shell: "ask" } }), model.provider);
    expect(first.status).toBe("interrupted");
    const second = await resume(compiled, threadId, true);
    expect(second.status).toBe("interrupted");
    expect(ran).toEqual(["exec:ls"]);
    expect((await resume(compiled, threadId, true)).status).toBe("completed");
    expect(ran).toEqual(["exec:ls", "exec:ls"]);
  });
});

describe("approvals in an embedded subgraph", () => {
  it("inherit the parent's host and graph-default policy as a floor", async () => {
    const child = { ...graph(), runtime: { checkpoint: { enabled: false } } };
    for (const [extra, runConfig] of [
      [{ config: { defaults: { approvals: { shell: "ask" } } } }, undefined],
      [{}, { approvals: { shell: "ask" } }],
    ] as const) {
      const model = loop(() => [exec("ls")]);
      const parent = {
        metadata: { name: "agent-approvals-parent" },
        ...extra,
        nodes: [{ id: "sub", type: "subgraph", spec: child }],
        edges: [
          { from: "START", to: "sub" },
          { from: "sub", to: "END" },
        ],
        runtime: { checkpoint: { enabled: true, backend: "memory" } },
      } as unknown as GraphSpec;
      const { compiled, threadId, first } = await start(parent, model.provider, runConfig ? { runConfig } : {});
      expect(first.status).toBe("interrupted");
      expect((first.interrupts![0]!.payload as { data: { category?: string } }).data.category).toBe("shell");
      expect(ran).toEqual([]);
      expect((await resume(compiled, threadId, true)).status).toBe("completed");
      expect(ran).toEqual(["exec:ls"]);
      ran.length = 0;
    }
  });
});

describe("an approval only releases the call the reviewer saw", () => {
  it("fails the node when the resumed model asks for a different call first, and runs neither", async () => {
    // Approve call A; the re-run model (no replayed turn) asks for B instead.
    const model = loop((run) => (run === 0 ? [exec("git status")] : [exec("rm -rf build"), exec("git status")]));
    const { compiled, threadId, first } = await start(graph({ approvals: { shell: "ask" } }), model.provider);
    expect(first.status).toBe("interrupted");
    const resumed = await resume(compiled, threadId, true);
    expect(resumed.status).toBe("error");
    expect(resumed.error).toMatchObject({ code: "APPROVAL_CALL_MISMATCH" });
    expect(String((resumed.error as { message?: string }).message)).toContain('the resumed agent asked for tool "apv_exec"');
    expect(ran).toEqual([]);
  });

  it("also ties an approval raised by an agent:beforeToolCall hook", async () => {
    const model = loop((run) => (run === 0 ? [read("public.txt")] : [read("secrets.txt")]));
    const hooks: Hook[] = [{ name: "look", phase: "agent:beforeToolCall", handler: () => ({ kind: "interrupt", reason: "Check the read" }) }];
    const { compiled, threadId, first } = await start(graph(), model.provider, { hooks });
    expect(first.status).toBe("interrupted");
    expect(first.interrupts![0]!.reason).toBe("Check the read");
    const resumed = await resume(compiled, threadId, true);
    expect(resumed.status).toBe("error");
    expect(resumed.error).toMatchObject({ code: "APPROVAL_CALL_MISMATCH" });
    expect(ran).toEqual([]);
  });

  it("runs an approved call the re-run model repeats identically, once", async () => {
    const model = loop(() => [exec("git status")]);
    const { compiled, threadId, first } = await start(graph({ approvals: { shell: "ask" } }), model.provider);
    expect(first.status).toBe("interrupted");
    expect((await resume(compiled, threadId, true)).status).toBe("completed");
    expect(ran).toEqual(["exec:git status"]);
    expect(model.runs()).toBe(2);
  });
});

describe("legacy with.permission: ask", () => {
  it("still asks for every tool call through the same gate", async () => {
    const model = loop(() => [read("a")]);
    const { compiled, threadId, first } = await start(graph({ with: { permission: "ask" } }), model.provider);
    expect(first.status).toBe("interrupted");
    expect((first.interrupts![0]!.payload as { data: unknown }).data).toMatchObject({ tool: "apv_read", category: "read", callId: "agent#0" });
    expect((await resume(compiled, threadId, true)).status).toBe("completed");
    expect(ran).toEqual(["read:a"]);
  });

  it("comes from the host's runConfig.permission and merges with approvals", async () => {
    const model = loop(() => [read("a")]);
    const { first } = await start(graph({ approvals: { read: "deny" } }), model.provider, { runConfig: { permission: "ask" } });
    expect(first.status).toBe("completed");
    expect(model.errors).toEqual(['Tool call "apv_read" refused: this node\'s approvals deny read tools.']);
  });
});

describe("ask_human", () => {
  /** A LangChain model that asks two questions, then answers with what it heard. */
  function twoQuestions() {
    const turns = [
      new AIMessage({ content: "", tool_calls: [{ name: "ask_human", args: { question: "first?", justification: "j" }, id: "q1" }] }),
      new AIMessage({ content: "", tool_calls: [{ name: "ask_human", args: { question: "second?", justification: "j" }, id: "q2" }] }),
      new AIMessage({ content: "done" }),
    ];
    let n = 0;
    const seen: string[] = [];
    const provider = createLangChainProvider({
      invoke: async (messages: unknown) => {
        for (const m of messages as Array<{ content?: unknown; _getType?: () => string }>) {
          if (m._getType?.() === "tool" && typeof m.content === "string" && !seen.includes(m.content)) seen.push(m.content);
        }
        return turns[Math.min(n++, turns.length - 1)]!;
      },
      bindTools() {
        return this;
      },
    } as never, { name: "loop" });
    return { provider, seen };
  }

  it("is never asked about, even under a blanket approvals: ask", async () => {
    const model = twoQuestions();
    const spec = graph({ approvals: "ask", with: { tools: [{ function: "ask_human" }] } });
    const { compiled, threadId, first } = await start(spec, model.provider);
    expect(first.status).toBe("interrupted");
    expect(first.interrupts![0]!.kind).toBe("question");
    const second = await resume(compiled, threadId, "one");
    expect(second.status).toBe("interrupted");
    expect(second.interrupts![0]!.kind).toBe("question");
    expect(second.interrupts![0]!.reason).toBe("second?");
  });

  it("gets its own answer when an earlier question's result is replayed", async () => {
    const model = twoQuestions();
    const spec = graph({ with: { tools: [{ function: "ask_human" }] } });
    const { compiled, threadId } = await start(spec, model.provider);
    expect((await resume(compiled, threadId, "one")).status).toBe("interrupted");
    expect((await resume(compiled, threadId, "two")).status).toBe("completed");
    expect(model.seen).toEqual(['{"answer":"one"}', '{"answer":"two"}']);
  });
});

describe("approvals on a placed agent node", () => {
  it("travel to the worker folded into the node", async () => {
    const { createFakeTransport } = await import("./placement/index.js");
    const transport = createFakeTransport({ w1: { labels: { labels: ["os:windows"], flowgraphVersion: "0.42" }, attach: { outcome: { status: "completed", state: {} } } } as never });
    const spec = graph({ runsOn: ["os:windows"], approvals: { write: "ask" } }, { config: { defaults: { approvals: { shell: "deny" } } } });
    const compiled = await compileGraph(spec, {
      providers: [loop(() => []).provider],
      runConfig: { approvals: { network: "ask" } },
      placement: { localLabels: ["os:macos"], topology: { targets: { w1: { url: "http://w1.test" } } }, transport },
    });
    await compiled.run({ input: {}, threadId: `apv-placed-${randomUUID()}` });
    const sent = transport.dispatchCalls[0]!.req.spec.nodes.find((n) => n.id === "agent") as { approvals?: Record<string, string> };
    expect(sent.approvals).toMatchObject({ shell: "deny", write: "ask", network: "ask", read: "allow" });
  });
});
