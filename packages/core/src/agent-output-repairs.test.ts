import { describe, expect, it } from "vitest";
import { GraphSpecSchema } from "@flowgraph/spec";
import { compileGraph } from "./compiler.js";
import { createScriptedProvider } from "./providers/index.js";
import type { AgentRequest } from "./providers/types.js";
import { schemaRepairPrompt } from "./nodes/agent.js";

const schema = {
  type: "object",
  required: ["tasks"],
  properties: { tasks: { type: "array", items: { type: "string" } } },
};

function graph(provider: string, withExtra: Record<string, unknown>) {
  return GraphSpecSchema.parse({
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "repairs" },
    state: { channels: { plan: { type: "object" } } },
    nodes: [{ id: "planner", type: "agent", provider, with: { prompt: "List the tasks.", schema, output: { to: "plan" }, ...withExtra } }],
    edges: [
      { from: "START", to: "planner" },
      { from: "planner", to: "END" },
    ],
  });
}

/** Replies with each output in turn and records every request. */
function scripted(name: string, outputs: unknown[]) {
  const requests: AgentRequest[] = [];
  const provider = createScriptedProvider(name, async (req) => {
    requests.push(req);
    return { output: outputs[Math.min(requests.length - 1, outputs.length - 1)], stopReason: "done" };
  });
  return { provider, requests };
}

describe("with.outputRepairs (R16)", () => {
  it("re-prompts with the validation errors and keeps the corrected reply", async () => {
    const { provider, requests } = scripted("repair-ok", [{ tasks: "a, b" }, { tasks: ["a", "b"] }]);
    const compiled = await compileGraph(graph("repair-ok", { outputRepairs: 2 }), { providers: [provider] });
    const steps: unknown[] = [];
    compiled.events.subscribe((e) => { if (e.type === "agent.step") steps.push(e.data); });
    const result = await compiled.run();
    expect(result.status).toBe("completed");
    expect(result.state["plan"]).toEqual({ tasks: ["a", "b"] });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.prompt).toContain("List the tasks.");
    expect(requests[1]!.prompt).toContain("/tasks must be array");
    expect(requests[1]!.prompt).toContain('"tasks": "a, b"');
    expect(requests[1]!.tools).toEqual([]);
    expect(steps).toContainEqual(expect.objectContaining({ type: "output.repair", attempt: 1, maxAttempts: 2 }));
  });

  it("fails with AGENT_OUTPUT_INVALID once the repairs run out", async () => {
    const { provider, requests } = scripted("repair-exhausted", [{ tasks: 1 }]);
    const result = await (await compileGraph(graph("repair-exhausted", { outputRepairs: 2 }), { providers: [provider] })).run();
    expect(result.status).toBe("error");
    expect(result.error).toMatchObject({ code: "AGENT_OUTPUT_INVALID" });
    expect(requests).toHaveLength(3);
  });

  it("does not re-prompt by default", async () => {
    const { provider, requests } = scripted("repair-default", [{ tasks: 1 }, { tasks: ["x"] }]);
    const result = await (await compileGraph(graph("repair-default", {}), { providers: [provider] })).run();
    expect(result.error).toMatchObject({ code: "AGENT_OUTPUT_INVALID" });
    expect(requests).toHaveLength(1);
  });

  it("repairs when the provider itself throws AGENT_OUTPUT_INVALID", async () => {
    let calls = 0;
    const provider = createScriptedProvider("repair-throws", async () => {
      calls++;
      if (calls === 1) throw Object.assign(new Error("provider schema: output does not match schema: /tasks must be array"), { code: "AGENT_OUTPUT_INVALID" });
      return { output: { tasks: ["ok"] }, stopReason: "done" };
    });
    const result = await (await compileGraph(graph("repair-throws", { outputRepairs: 1 }), { providers: [provider] })).run();
    expect(result.status).toBe("completed");
    expect(result.state["plan"]).toEqual({ tasks: ["ok"] });
    expect(calls).toBe(2);
  });

  it("rejects more than 5 repairs", async () => {
    const { provider } = scripted("repair-max", [{ tasks: [] }]);
    await expect(compileGraph(graph("repair-max", { outputRepairs: 6 }), { providers: [provider] })).rejects.toThrow(/outputRepairs/);
  });

  it("truncates a huge rejected reply in the repair prompt", () => {
    const prompt = schemaRepairPrompt("task", "x".repeat(30_000), "bad");
    expect(prompt.length).toBeLessThan(21_000);
    expect(prompt).toContain("(truncated)");
  });
});
