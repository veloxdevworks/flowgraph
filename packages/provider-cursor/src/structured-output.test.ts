import { describe, it, expect } from "vitest";
import { compileGraph, type GraphSpec } from "@flowgraph/core";
import { createCursorProvider, type CursorAgentFactory } from "./provider.js";

/** A fake Cursor agent that answers each send with the next scripted reply and records what it was sent. */
function scriptedAgent(replies: string[]): { factory: CursorAgentFactory; sent: string[]; agents: number } {
  const rec = { sent: [] as string[], agents: 0, factory: undefined as unknown as CursorAgentFactory };
  rec.factory = async () => {
    rec.agents++;
    return {
      async send(message: unknown) {
        rec.sent.push(typeof message === "string" ? message : JSON.stringify(message));
        const reply = replies[Math.min(rec.sent.length - 1, replies.length - 1)]!;
        return {
          async *stream() {},
          async wait() {
            return { status: "finished", result: reply };
          },
        };
      },
      async [Symbol.asyncDispose]() {},
    };
  };
  return rec;
}

const schema = {
  type: "object",
  properties: { verdict: { type: "string", enum: ["pass", "fail"] } },
  required: ["verdict"],
  additionalProperties: false,
};

const spec = (withBlock: Record<string, unknown>): GraphSpec =>
  ({
    metadata: { name: "cursor-structured" },
    state: { channels: { answer: { type: "object" } } },
    nodes: [{ id: "judge", type: "agent", provider: "cursor", with: { prompt: "Judge it", output: { to: "answer" }, ...withBlock } }],
    edges: [
      { from: "START", to: "judge" },
      { from: "judge", to: "END" },
    ],
    runtime: { checkpoint: { enabled: false } },
  }) as unknown as GraphSpec;

async function run(replies: string[], withBlock: Record<string, unknown> = { schema }, outputRepairs?: number) {
  const agent = scriptedAgent(replies);
  const provider = createCursorProvider({
    apiKey: "test-key",
    agentFactory: agent.factory,
    ...(outputRepairs !== undefined ? { outputRepairs } : {}),
  });
  const events: Array<{ type: string; data: unknown }> = [];
  const compiled = await compileGraph(spec(withBlock), {
    providers: [provider],
    sinks: [(e) => { events.push({ type: e.type, data: (e as { data?: unknown }).data }); }],
  });
  const r = await compiled.run({ input: {} });
  return { r, agent, events };
}

describe("Cursor structured output repair", () => {
  it("accepts valid JSON on the first reply without a repair turn", async () => {
    const { r, agent } = await run(['{"verdict":"pass"}']);
    expect(r.status).toBe("completed");
    expect(r.state["answer"]).toEqual({ verdict: "pass" });
    expect(agent.sent).toHaveLength(1);
  });

  it("feeds validation errors back on the same agent and accepts the repaired reply", async () => {
    const { r, agent, events } = await run(['{"verdict":"maybe"}', 'Sure: {"verdict":"fail"}']);
    expect(r.status).toBe("completed");
    expect(r.state["answer"]).toEqual({ verdict: "fail" });
    expect(agent.agents).toBe(1);
    expect(agent.sent).toHaveLength(2);
    expect(agent.sent[1]).toContain("did not match the required JSON schema");
    expect(agent.sent[1]).toMatch(/verdict/);
    expect(agent.sent[1]).toContain(JSON.stringify(schema));
    const repairs = events.filter((e) => e.type === "agent.step" && (e.data as { type?: string })?.type === "output.repair");
    expect(repairs).toHaveLength(1);
  });

  it("repairs prose that has no JSON at all", async () => {
    const { r, agent } = await run(["I think it passes.", '{"verdict":"pass"}']);
    expect(r.status).toBe("completed");
    expect(r.state["answer"]).toEqual({ verdict: "pass" });
    expect(agent.sent).toHaveLength(2);
  });

  it("stops after two repairs and fails with AGENT_OUTPUT_INVALID", async () => {
    const { r, agent } = await run(['{"verdict":1}']);
    expect(r.status).toBe("error");
    expect(r.error).toMatchObject({ code: "AGENT_OUTPUT_INVALID", retryable: false });
    expect(agent.sent).toHaveLength(3);
  });

  it("honors outputRepairs: 0", async () => {
    const { r, agent } = await run(['{"verdict":1}'], { schema }, 0);
    expect(r.status).toBe("error");
    expect(r.error).toMatchObject({ code: "AGENT_OUTPUT_INVALID" });
    expect(agent.sent).toHaveLength(1);
  });

  it("fails an invalid schema immediately with AGENT_SCHEMA_INVALID and no repair", async () => {
    // compileGraph already rejects a static bad schema; this covers a host that
    // calls the adapter directly.
    const agent = scriptedAgent(['{"verdict":"pass"}']);
    const provider = createCursorProvider({ apiKey: "test-key", agentFactory: agent.factory });
    const ctx = {
      node: { nodeId: "judge" },
      emit() {},
      invokeTool: async () => undefined,
      checkToolCall: async (_n: string, a: unknown) => a,
      reportToolResult: async (_n: string, _a: unknown, r: unknown) => r,
    } as unknown as Parameters<typeof provider.run>[1];
    await expect(
      provider.run({ prompt: "Judge it", tools: [], permission: "auto", schema: { type: "not-a-type" } }, ctx),
    ).rejects.toMatchObject({ code: "AGENT_SCHEMA_INVALID", retryable: false });
    expect(agent.sent).toHaveLength(1);
  });

  it("rejects an outputRepairs value outside 0–2", async () => {
    const { r, agent } = await run(['{"verdict":1}'], { schema }, 5);
    expect(r.status).toBe("error");
    expect(r.error?.message).toMatch(/outputRepairs/);
    expect(agent.sent).toHaveLength(1);
  });

  it("counts every repair turn in usage", async () => {
    const { events } = await run(['{"verdict":"maybe"}', '{"verdict":"pass"}']);
    const usage = events.filter((e) => e.type === "agent.usage").map((e) => e.data as { inputTokens: number });
    const single = await run(['{"verdict":"pass"}']);
    const singleUsage = single.events.filter((e) => e.type === "agent.usage").map((e) => e.data as { inputTokens: number });
    expect(usage[0]!.inputTokens).toBeGreaterThan(singleUsage[0]!.inputTokens);
  });
});
