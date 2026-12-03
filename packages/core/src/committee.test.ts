import { describe, expect, it } from "vitest";
import { createCommitteeGraph, GraphSpecSchema, readCommitteeConfig, type CommitteeConfig, type GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "./compiler.js";
import { validateSpec } from "./loader.js";
import { createScriptedProvider } from "./providers/index.js";

const candidates = [
  { provider: "test", model: "a", family: "one", pinned: true },
  { provider: "test", model: "b", family: "one" },
  { provider: "test", model: "c", family: "two" },
  { provider: "test", model: "d", family: "three" },
];
const config: CommitteeConfig = {
  prompt: "Which design?", context: "Two proposals", rubric: "Ease of adoption",
  supervisor: { provider: "test", model: "chair" }, candidates,
};
const final = { answer: "Choose A", disagreements: ["B has lower running costs."], status: "resolved" };

describe("Committee subgraph preset", () => {
  it.each([
    ["auto", ["a", "c", "d"]],
    ["manual", ["a", "b", "c", "d"]],
  ] as const)("runs a %s panel with independent inputs and identifies the actual panel", async (selection, expected) => {
    const calls: string[] = [];
    const provider = createScriptedProvider("test", (request) => {
      calls.push(request.model!);
      if (request.model === "chair") {
        for (const model of expected) expect(request.prompt).toContain(`assessment on ${model}`);
        return { output: final, stopReason: "done" };
      }
      expect(request.prompt).toContain("Ease of adoption");
      expect(request.prompt).not.toContain("assessment on ");
      return { output: { assessment: `assessment on ${request.model}` }, stopReason: "done" };
    });
    const child = GraphSpecSchema.parse(createCommitteeGraph({ ...config, selection })) as GraphSpec;
    expect(readCommitteeConfig(child)).toMatchObject({ ...config, selection });
    expect(validateSpec(child).filter(d => d.severity === "error")).toEqual([]);
    const graph = await compileGraph(child, { providers: [provider] });
    const run = await graph.run({ input: {} });
    expect(run.error).toBeUndefined();
    expect(calls.slice(0, -1).sort()).toEqual([...expected].sort());
    expect(calls.at(-1)).toBe("chair");
    expect(run.state.result).toMatchObject({
      ...final, missingMembers: [],
      panel: { members: expected.map(model => ({ model })), supervisor: config.supervisor },
      responses: expected.map(model => ({ model, assessment: `assessment on ${model}` })),
    });
  });

  it("chooses per invocation, keeps pinned seats, and discards responses from previous iterations", async () => {
    const calls: string[] = [];
    let iteration = 0;
    const provider = createScriptedProvider("test", (req, ctx) => {
      if (ctx.node.nodeId === "select-panel") {
        iteration++;
        expect(req.prompt).toContain(iteration === 1 ? "First question" : "Second question");
        return { output: { selected: [iteration === 1 ? "member2" : "member3"], brief: `Brief ${iteration}` }, stopReason: "done" };
      }
      if (ctx.node.nodeId === "synthesize") {
        expect(req.prompt).toContain(`Brief ${iteration}`);
        if (iteration === 2) expect(req.prompt).not.toContain("response from iteration 1");
        return { output: final, stopReason: "done" };
      }
      calls.push(req.model!);
      return { output: { assessment: `response from iteration ${iteration}` }, stopReason: "done" };
    });
    const child = createCommitteeGraph({ ...config, selection: "supervisor", size: 2 });
    const spec: GraphSpec = {
      apiVersion: "flowgraph/v1", kind: "Graph", metadata: { name: "committee-loop" },
      state: { channels: { question: { type: "string", default: "First question" }, decision: { type: "object" } } },
      nodes: [
        { id: "committee", type: "subgraph", spec: child, with: { stateMap: { in: { prompt: "question" }, out: { decision: "result" } } } },
        { id: "next", type: "router", with: { mode: "rules", routes: [
          { name: "again", when: "{{ state.question == 'First question' }}", to: "committee" },
          { name: "done", default: true, to: "END" },
        ], output: { map: { question: "{{ 'Second question' }}" } } } },
      ],
      edges: [{ from: "START", to: "committee" }, { from: "committee", to: "next" }],
    };
    const graph = await compileGraph(spec, { providers: [provider] });
    const run = await graph.run({ input: {} });
    expect(run.error).toBeUndefined();
    expect(iteration).toBe(2);
    expect(calls.sort()).toEqual(["a", "a", "b", "c"]);
    expect(run.state.decision).toMatchObject({
      ...final, panel: { members: [{ model: "a" }, { model: "c" }], reason: "Brief 2" },
      responses: [{ model: "a" }, { model: "c" }], missingMembers: [],
    });
  });

  it.each([1, 2])("enforces quorum when %i of three reviewers fail", async failed => {
    let syntheses = 0;
    const provider = createScriptedProvider("test", (req) => {
      if (req.model === "chair") {
        syntheses++;
        return { output: final, stopReason: "done" };
      }
      if (req.model === "c" || (failed === 2 && req.model === "d")) throw new Error("reviewer unavailable");
      return { output: { assessment: "recommendation" }, stopReason: "done" };
    });
    const graph = await compileGraph(createCommitteeGraph({ ...config, minimumResponses: 2 }), { providers: [provider] });
    const run = await graph.run({ input: {} });
    if (failed === 1) {
      expect(run.error).toBeUndefined();
      expect(run.state.result).toMatchObject({ ...final, missingMembers: [{ model: "c" }], responses: [{ model: "a" }, { model: "d" }] });
      expect(syntheses).toBe(1);
    } else {
      expect(run.error?.message).toContain("received 1 of 3");
      expect(syntheses).toBe(0);
    }
  });

  it("reports an empty panel when an edited dispatch has no eligible members", async () => {
    const spec = createCommitteeGraph(config);
    expect(validateSpec(spec).map(diagnostic => diagnostic.code)).not.toContain("ROUTER_NO_DEFAULT");
    const dispatch = spec.nodes.find(node => node.id === "dispatch")!;
    dispatch.input = Object.fromEntries(Object.keys(dispatch.input!).map(id => [id, []]));
    const calls: string[] = [];
    const provider = createScriptedProvider("test", req => {
      calls.push(req.model!);
      return { output: {}, stopReason: "done" };
    });
    const graph = await compileGraph(spec, { providers: [provider] });
    const run = await graph.run({ input: {} });
    expect(run.error?.message).toContain("Committee dispatch selected no members");
    expect(calls).toEqual([]);
  });

  it("rejects a supervisor choice outside the eligible unpinned seats before dispatch", async () => {
    const calls: string[] = [];
    const provider = createScriptedProvider("test", (req) => {
      calls.push(req.model!);
      return { output: { selected: ["member1"], brief: "Attempted duplicate pin" }, stopReason: "done" };
    });
    const graph = await compileGraph(createCommitteeGraph({ ...config, selection: "supervisor", size: 2 }), { providers: [provider] });
    const run = await graph.run({ input: {} });
    expect(run.error?.message).toContain("schema");
    expect(calls).toEqual(["chair"]);
  });

  it("validates and runs a supervisor-selected panel from a large catalog", async () => {
    const graphSpec = createCommitteeGraph({
      ...config, selection: "supervisor", size: 2,
      candidates: Array.from({ length: 150 }, (_, i) => ({ provider: "test", model: `model-${i + 1}` })),
    });
    expect(validateSpec(graphSpec).filter(d => d.severity === "error")).toEqual([]);
    const provider = createScriptedProvider("test", (req, ctx) => {
      if (ctx.node.nodeId === "select-panel")
        return { output: { selected: ["member2", "member150"], brief: "Select complementary members." }, stopReason: "done" };
      if (ctx.node.nodeId === "synthesize") return { output: final, stopReason: "done" };
      return { output: { assessment: req.model }, stopReason: "done" };
    });
    const graph = await compileGraph(graphSpec, { providers: [provider] });
    const run = await graph.run({ input: {} });
    expect(run.error).toBeUndefined();
    expect(run.state.result).toMatchObject({ responses: [{ model: "model-2" }, { model: "model-150" }], missingMembers: [] });
  });

  it("rejects impossible or duplicate panels at authoring time", () => {
    expect(() => createCommitteeGraph({ ...config, candidates: [candidates[0]!, candidates[0]!] })).toThrow(/distinct/);
    expect(() => createCommitteeGraph({ ...config, size: 9 })).toThrow(/eligible/);
    expect(() => createCommitteeGraph({ ...config, minimumResponses: 4, size: 2 })).toThrow(/Minimum responses/);
  });
});
