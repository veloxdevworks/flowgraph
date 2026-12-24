import { randomUUID } from "node:crypto";
import { MemorySaver } from "@langchain/langgraph";
import { beforeAll, describe, expect, it } from "vitest";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "../compiler.js";
import "../nodes/index.js";
import { registerTool } from "../providers/registry.js";
import { defineProvider } from "../providers/types.js";
import { createInMemoryMemoryBackend } from "./in-memory.js";
import { tupleForScope } from "./scope.js";
import { MEMORY_DEFAULT_LIMITS } from "./types.js";

const identity = { org: "acme", project: "web" };
const tuple = tupleForScope({ ...identity, graph: "recall-replay", user: "" }, "graph");

beforeAll(() => {
  registerTool({
    name: "recallReplayHold",
    description: "pause for a person",
    handler: async (_args, ctx) => ctx.interrupt({ reason: "hold" }),
  });
});

type Step = "remember" | "hold" | "fail-once";

function setup(steps: Step[], opts: { prompt?: string; retry?: boolean } = {}) {
  /** Prompt and system prompt of each provider call. */
  const requests: Array<{ prompt: string; system: string | undefined }> = [];
  let failed = false;
  const provider = defineProvider({
    name: "recall-replay",
    capabilities: { toolCalling: true, structuredOutput: false, streaming: false },
    async run(req, ctx) {
      requests.push({ prompt: req.prompt, system: req.system });
      for (const step of steps) {
        if (step === "remember") await ctx.invokeTool("remember", { scope: "graph", key: "learned", value: "new note" });
        else if (step === "hold") await ctx.invokeTool("recallReplayHold", {});
        else if (!failed) {
          failed = true;
          throw Object.assign(new Error("overloaded"), { retryable: true });
        }
      }
      return { output: "ok", stopReason: "done" };
    },
  });
  const spec = {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "recall-replay" },
    state: { channels: {} },
    nodes: [
      {
        id: "a",
        type: "agent",
        provider: "recall-replay",
        ...(opts.retry ? { retry: { maxAttempts: 2, initialIntervalMs: 1 } } : {}),
        with: {
          prompt: opts.prompt ?? "go",
          tools: [{ function: "recallReplayHold" }],
          memory: { recall: [{ id: "notes", scopes: ["graph"] }], agentWrites: { scopes: ["graph"] } },
        },
      },
    ],
    edges: [
      { from: "START", to: "a" },
      { from: "a", to: "END" },
    ],
    runtime: { memory: {} },
  } as unknown as GraphSpec;
  const backend = createInMemoryMemoryBackend();
  const saver = new MemorySaver();
  const threadId = randomUUID();
  // A fresh compile per call, as when another process resumes the thread.
  const compile = () => compileGraph(spec, { checkpointer: saver, providers: [provider] as never, memory: { backend, identity } });
  return {
    requests,
    put: (value: string) => backend.write({ kind: "put", tuple, key: "seed", value, limits: MEMORY_DEFAULT_LIMITS }),
    get: (key: string) => backend.get(tuple, key),
    run: async (id = threadId) => (await compile()).run({ threadId: id, onInterrupt: "fail" }),
    resume: async () => (await compile()).resume({ threadId, resume: true, onInterrupt: "fail" }),
  };
}

describe("recall across retries and resumes", () => {
  it("resumes an agent that saved a note before it paused", async () => {
    const t = setup(["remember", "hold"]);
    await t.put("first");
    expect((await t.run()).status).toBe("interrupted");
    expect((await t.resume()).status).toBe("completed");
    expect(t.requests).toHaveLength(2);
    expect(t.requests[1]).toEqual(t.requests[0]);
    expect(t.requests[1]!.system).toContain("first");
    expect(t.requests[1]!.system).not.toContain("new note");
    expect((await t.get("agent/learned"))?.version).toBe(1);
  });

  it("retries an agent that saved a note before the provider failed", async () => {
    const t = setup(["remember", "fail-once"], { retry: true });
    expect((await t.run()).status).toBe("completed");
    expect(t.requests).toHaveLength(2);
    expect(t.requests[1]).toEqual(t.requests[0]);
    expect((await t.get("agent/learned"))?.version).toBe(1);
  });

  it("keeps recall a template placed in the prompt when another run changes memory during the pause", async () => {
    const t = setup(["hold"], { prompt: "Notes: {{ memory.notes }}" });
    await t.put("first");
    expect((await t.run()).status).toBe("interrupted");
    await t.put("changed");
    expect((await t.resume()).status).toBe("completed");
    expect(t.requests[1]!.prompt).toContain("first");
    expect(t.requests[1]!.prompt).not.toContain("changed");
  });

  it("a new run reads memory again", async () => {
    const t = setup(["remember"]);
    expect((await t.run()).status).toBe("completed");
    expect((await t.run(randomUUID())).status).toBe("completed");
    expect(t.requests[0]!.system).not.toContain("new note");
    expect(t.requests[1]!.system).toContain("new note");
  });
});
