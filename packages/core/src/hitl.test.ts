import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileGraph } from "./compiler.js";
import { mockProvider } from "./providers/index.js";
import { registerTool } from "./providers/registry.js";
import { askHuman, askHumanTool, legacyAskHuman } from "./providers/ask-human.js";
import type { FlowgraphEvent } from "./events.js";
import type { GraphSpec } from "@flowgraph/spec";

function hitlGraph(
  mode: "approve" | "question" | "choice",
  extra: Record<string, unknown> = {},
): GraphSpec {
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "hitl-graph" },
    state: { channels: { gateResult: { type: "object" } } },
    nodes: [
      {
        id: "human-gate",
        type: "hitl",
        with: {
          mode,
          message: "Please respond",
          ...(mode === "choice" ? { choices: ["a", "b"] } : {}),
          output: { to: "gateResult" },
          ...extra,
        },
      },
    ],
    edges: [
      { from: "START", to: "human-gate" },
      { from: "human-gate", to: "END" },
    ],
    runtime: { checkpoint: { enabled: true, backend: "memory" } },
  } as unknown as GraphSpec;
}

describe("hitl node", () => {
  it("approve mode interrupts with kind approval and maps resume to approved", async () => {
    const compiled = await compileGraph(hitlGraph("approve"), {});
    const r1 = await compiled.run({ threadId: "hitl-approve", onInterrupt: "fail" });
    expect(r1.status).toBe("interrupted");
    expect(r1.interrupts?.[0]?.kind).toBe("approval");

    const r2 = await compiled.resume({
      threadId: "hitl-approve",
      resume: { approved: true },
      onInterrupt: "fail",
    });
    expect(r2.status).toBe("completed");
    expect((r2.state["gateResult"] as { approved: boolean }).approved).toBe(true);
  });

  it("question mode interrupts with kind question and maps resume to answer", async () => {
    const compiled = await compileGraph(hitlGraph("question"), {});
    const r1 = await compiled.run({ threadId: "hitl-q", onInterrupt: "fail" });
    expect(r1.status).toBe("interrupted");
    expect(r1.interrupts?.[0]?.kind).toBe("question");

    const r2 = await compiled.resume({
      threadId: "hitl-q",
      resume: { answer: "clarified" },
      onInterrupt: "fail",
    });
    expect(r2.status).toBe("completed");
    expect((r2.state["gateResult"] as { answer: string }).answer).toBe("clarified");
  });

  it("choice mode interrupts with kind choice and maps resume to choice", async () => {
    const compiled = await compileGraph(hitlGraph("choice"), {});
    const r1 = await compiled.run({ threadId: "hitl-c", onInterrupt: "fail" });
    expect(r1.status).toBe("interrupted");
    expect(r1.interrupts?.[0]?.kind).toBe("choice");
    expect(r1.interrupts?.[0]?.choices).toEqual(["a", "b"]);

    const r2 = await compiled.resume({
      threadId: "hitl-c",
      resume: { choice: "b" },
      onInterrupt: "fail",
    });
    expect(r2.status).toBe("completed");
    expect((r2.state["gateResult"] as { choice: string }).choice).toBe("b");
  });

  it("approve mode accepts a bare boolean resume", async () => {
    const compiled = await compileGraph(hitlGraph("approve"), {});
    await compiled.run({ threadId: "hitl-bool", onInterrupt: "fail" });
    const r2 = await compiled.resume({
      threadId: "hitl-bool",
      resume: true,
      onInterrupt: "fail",
    });
    expect(r2.status).toBe("completed");
    expect((r2.state["gateResult"] as { approved: boolean }).approved).toBe(true);
  });

  it("an in-process answer of false, null, or undefined denies the approval", async () => {
    for (const answer of [false, null, undefined]) {
      const compiled = await compileGraph(hitlGraph("approve"), {});
      let asked = 0;
      const r = await compiled.run({
        threadId: `hitl-deny-${String(answer)}`,
        onInterrupt: "prompt",
        resolveInterrupt: async () => {
          asked++;
          return answer;
        },
      });
      expect(r.error?.message).toBeUndefined();
      expect(r.status).toBe("completed");
      expect(asked).toBe(1);
      expect((r.state["gateResult"] as { approved: boolean }).approved).toBe(false);
    }
  });

  it("choice mode maps a 1-based index to the choice string", async () => {
    const compiled = await compileGraph(hitlGraph("choice"), {});
    await compiled.run({ threadId: "hitl-idx", onInterrupt: "fail" });
    const r2 = await compiled.resume({
      threadId: "hitl-idx",
      resume: "2",
      onInterrupt: "fail",
    });
    expect(r2.status).toBe("completed");
    expect((r2.state["gateResult"] as { choice: string }).choice).toBe("b");
  });

  it("choice mode rejects an invalid choice", async () => {
    const compiled = await compileGraph(hitlGraph("choice"), {});
    await compiled.run({ threadId: "hitl-bad", onInterrupt: "fail" });
    const r2 = await compiled.resume({
      threadId: "hitl-bad",
      resume: { choice: "nope" },
      onInterrupt: "fail",
    });
    expect(r2.status).toBe("interrupted");
    expect(r2.interrupts?.[0]?.validationError).toContain("Invalid choice");
    const r3 = await compiled.resume({ threadId: "hitl-bad", resume: "a", onInterrupt: "fail" });
    expect(r3.status).toBe("completed");
    expect((r3.state["gateResult"] as { choice: string }).choice).toBe("a");
  });

  it("approve mode records a falsy external resume as a denial", async () => {
    const compiled = await compileGraph(hitlGraph("approve"), {});
    for (const [i, answer] of [false, null, 0, ""].entries()) {
      const threadId = `hitl-ext-deny-${i}`;
      await compiled.run({ threadId, onInterrupt: "fail" });
      const r = await compiled.resume({ threadId, resume: answer, onInterrupt: "fail" });
      expect(r.status).toBe("completed");
      expect((r.state["gateResult"] as { approved: boolean }).approved).toBe(false);
    }
  });

  it("a resume with no value fails and leaves the approval pending", async () => {
    const compiled = await compileGraph(hitlGraph("approve"), {});
    await compiled.run({ threadId: "hitl-no-value", onInterrupt: "fail" });
    // A JavaScript caller can leave `resume` out entirely.
    const noKey = { threadId: "hitl-no-value", onInterrupt: "fail" } as Parameters<typeof compiled.resume>[0];
    await expect(compiled.resume(noKey)).rejects.toThrow(
      /needs a value for its pending interrupt/,
    );
    await expect(
      compiled.resume({ threadId: "hitl-no-value", resume: undefined, onInterrupt: "fail" }),
    ).rejects.toMatchObject({ code: "RESUME_VALUE_REQUIRED" });
    const snap = await compiled.getState("hitl-no-value");
    expect(snap?.interrupts).toHaveLength(1);
    expect(snap?.values["gateResult"] ?? null).toBeNull();

    const r = await compiled.resume({ threadId: "hitl-no-value", resume: true, onInterrupt: "fail" });
    expect(r.status).toBe("completed");
    expect((r.state["gateResult"] as { approved: boolean }).approved).toBe(true);
  });

  it("choice mode reads a number only as a 1-based index, even with numeric labels", async () => {
    const compiled = await compileGraph(hitlGraph("choice", { choices: ["2", "1"] }), {});
    const cases: Array<[unknown, string]> = [[1, "2"], [{ choice: 1 }, "2"], [2, "1"], ["1", "1"], ["2", "2"]];
    for (const [i, [answer, expected]] of cases.entries()) {
      const threadId = `hitl-numeric-labels-${i}`;
      await compiled.run({ threadId, onInterrupt: "fail" });
      const r = await compiled.resume({ threadId, resume: answer, onInterrupt: "fail" });
      expect(r.status).toBe("completed");
      expect((r.state["gateResult"] as { choice: string }).choice).toBe(expected);
    }
    await compiled.run({ threadId: "hitl-numeric-out-of-range", onInterrupt: "fail" });
    const r = await compiled.resume({ threadId: "hitl-numeric-out-of-range", resume: 3, onInterrupt: "fail" });
    expect(r.status).toBe("interrupted");
    expect(r.interrupts?.[0]?.validationError).toContain("Invalid choice 3");
  });

  it("choice mode maps a numeric 1-based index to the choice string", async () => {
    const compiled = await compileGraph(hitlGraph("choice"), {});
    await compiled.run({ threadId: "hitl-num", onInterrupt: "fail" });
    const r = await compiled.resume({ threadId: "hitl-num", resume: 2, onInterrupt: "fail" });
    expect(r.status).toBe("completed");
    expect((r.state["gateResult"] as { choice: string }).choice).toBe("b");
  });

  it("choice mode accepts a valid answer after an invalid one, truthy or falsy", async () => {
    const compiled = await compileGraph(hitlGraph("choice"), {});
    const invalid: unknown[] = ["nope", 5, { choice: "nope" }, false, null, 0, ""];
    const valid: Array<[unknown, string]> = [["b", "b"], [2, "b"], ["1", "a"], [{ choice: "a" }, "a"]];
    let n = 0;
    for (const bad of invalid) {
      for (const [good, expected] of valid) {
        const threadId = `hitl-retry-${n++}`;
        await compiled.run({ threadId, onInterrupt: "fail" });
        const r1 = await compiled.resume({ threadId, resume: bad, onInterrupt: "fail" });
        expect(r1.status).toBe("interrupted");
        expect(r1.interrupts?.[0]?.validationError).toContain("Invalid choice");
        const r2 = await compiled.resume({ threadId, resume: good, onInterrupt: "fail" });
        expect(r2.status).toBe("completed");
        expect((r2.state["gateResult"] as { choice: string }).choice).toBe(expected);
      }
    }
  });

  it("choice mode re-prompts in process and accepts a valid answer after an invalid one", async () => {
    const compiled = await compileGraph(hitlGraph("choice"), {});
    for (const [i, answers] of [[5, 1], ["nope", 2], [0, "b"], [false, 1], [null, "a"]].entries()) {
      let asked = 0;
      const r = await compiled.run({
        threadId: `hitl-inproc-retry-${i}`,
        onInterrupt: "prompt",
        resolveInterrupt: async () => answers[asked++],
      });
      expect(r.status).toBe("completed");
      expect(asked).toBe(2);
      expect((r.state["gateResult"] as { choice: string }).choice).toBe(
        answers[1] === 1 || answers[1] === "a" ? "a" : "b",
      );
    }
  });
});

function parallelHitlSpec(): GraphSpec {
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "parallel-hitl" },
    state: {
      channels: {
        gateA: { type: "object" },
        gateB: { type: "object" },
      },
    },
    nodes: [
      {
        id: "gate-a",
        type: "hitl",
        with: { mode: "approve", message: "Approve A?", output: { to: "gateA" } },
      },
      {
        id: "gate-b",
        type: "hitl",
        with: { mode: "question", message: "Answer B?", output: { to: "gateB" } },
      },
    ],
    edges: [
      { from: "START", to: ["gate-a", "gate-b"] },
      { from: "gate-a", to: "END" },
      { from: "gate-b", to: "END" },
    ],
    runtime: { checkpoint: { enabled: true, backend: "memory" } },
  } as unknown as GraphSpec;
}

describe("parallel HITL interrupts", () => {
  it("resumes both pending interrupts via an id-keyed map", async () => {
    const compiled = await compileGraph(parallelHitlSpec(), {});
    const r1 = await compiled.run({ threadId: "hitl-par", onInterrupt: "fail" });
    expect(r1.status).toBe("interrupted");
    expect(r1.interrupts).toHaveLength(2);

    const byNode = new Map(
      (r1.interrupts ?? []).map((it) => {
        const data = (it.payload as { data?: { __nodeId?: string } } | undefined)?.data;
        return [data?.__nodeId ?? it.id, it];
      }),
    );
    const a = byNode.get("gate-a");
    const b = byNode.get("gate-b");
    expect(a?.kind).toBe("approval");
    expect(b?.kind).toBe("question");

    const r2 = await compiled.resume({
      threadId: "hitl-par",
      resume: {
        [a!.id]: { approved: true },
        [b!.id]: { answer: "clarified" },
      },
      onInterrupt: "fail",
    });
    expect(r2.status).toBe("completed");
    expect((r2.state["gateA"] as { approved: boolean }).approved).toBe(true);
    expect((r2.state["gateB"] as { answer: string }).answer).toBe("clarified");
  });

  it("an in-process answer of false applies to every pending interrupt", async () => {
    const compiled = await compileGraph(parallelHitlSpec(), {});
    let asked = 0;
    const r = await compiled.run({
      threadId: "hitl-par-deny",
      onInterrupt: "prompt",
      resolveInterrupt: async (pending) => {
        asked++;
        expect(pending).toHaveLength(2);
        return false;
      },
    });
    expect(r.status).toBe("completed");
    expect(asked).toBe(1);
    expect((r.state["gateA"] as { approved: boolean }).approved).toBe(false);
    expect(r.state["gateB"]).toBeDefined();
  });

  it("an external resume of false applies to every pending interrupt", async () => {
    const compiled = await compileGraph(parallelHitlSpec(), {});
    const r1 = await compiled.run({ threadId: "hitl-par-ext-deny", onInterrupt: "fail" });
    expect(r1.interrupts).toHaveLength(2);
    const r2 = await compiled.resume({ threadId: "hitl-par-ext-deny", resume: false, onInterrupt: "fail" });
    expect(r2.status).toBe("completed");
    expect((r2.state["gateA"] as { approved: boolean }).approved).toBe(false);
    expect((r2.state["gateB"] as { answer: string }).answer).toBe("false");
  });

  it("refuses an unkeyed truthy resume when several interrupts are pending", async () => {
    const compiled = await compileGraph(parallelHitlSpec(), {});
    const r1 = await compiled.run({ threadId: "hitl-par-unkeyed", onInterrupt: "fail" });
    expect(r1.interrupts).toHaveLength(2);
    await expect(
      compiled.resume({ threadId: "hitl-par-unkeyed", resume: { approved: true }, onInterrupt: "fail" }),
    ).rejects.toMatchObject({ code: "RESUME_MAP_REQUIRED" });
    const snap = await compiled.getState("hitl-par-unkeyed");
    expect(snap?.interrupts).toHaveLength(2);
  });

  it("names unknown or extra resume keys", async () => {
    const compiled = await compileGraph(parallelHitlSpec(), {});
    const r1 = await compiled.run({ threadId: "hitl-unknown-keys", onInterrupt: "fail" });
    expect(r1.interrupts).toHaveLength(2);
    const first = r1.interrupts![0]!;
    const typo = "ffffffffffffffffffffffffffffffff";
    await expect(
      compiled.resume({
        threadId: "hitl-unknown-keys",
        resume: { [first.id]: { approved: true }, [typo]: { approved: true } },
        onInterrupt: "fail",
      }),
    ).rejects.toMatchObject({
      code: "RESUME_MAP_REQUIRED",
      message: expect.stringContaining(typo),
    });
    await expect(
      compiled.resume({
        threadId: "hitl-unknown-keys",
        resume: { [first.id]: { approved: true }, extra: true },
        onInterrupt: "fail",
      }),
    ).rejects.toMatchObject({
      code: "RESUME_MAP_REQUIRED",
      message: expect.stringContaining("extra"),
    });
    const snap = await compiled.getState("hitl-unknown-keys");
    expect(snap?.interrupts).toHaveLength(2);
  });

  it("onInterrupt approve auto-approves every pending parallel gate", async () => {
    const spec = parallelHitlSpec();
    const gateB = spec.nodes.find((node) => node.id === "gate-b");
    if (gateB) gateB.with = { mode: "approve", message: "B?", output: { to: "gateB" } };
    const compiled = await compileGraph(spec, {});
    const r = await compiled.run({ threadId: "hitl-par-approve", onInterrupt: "approve" });
    expect(r.status).toBe("completed");
    expect(r.error).toBeUndefined();
    expect(r.state["gateA"]).toMatchObject({ approved: true });
    expect(r.state["gateB"]).toMatchObject({ approved: true });
  });

  it("continueRun requires explicit answers for parallel human decisions", async () => {
    const compiled = await compileGraph(parallelHitlSpec(), {});
    const first = await compiled.run({ threadId: "hitl-par-continue", onInterrupt: "fail" });
    expect(first.status).toBe("interrupted");
    expect(first.interrupts).toHaveLength(2);
    await expect(compiled.continueRun({ threadId: "hitl-par-continue", onInterrupt: "fail" })).rejects.toMatchObject({ code: "RESUME_VALUE_REQUIRED" });
    expect((await compiled.getState("hitl-par-continue"))?.interrupts).toHaveLength(2);
  });

  it("partial map resume re-raises the remaining interrupt", async () => {
    const compiled = await compileGraph(parallelHitlSpec(), {});
    const r1 = await compiled.run({ threadId: "hitl-partial", onInterrupt: "fail" });
    expect(r1.interrupts).toHaveLength(2);

    const first = r1.interrupts![0]!;
    const firstNode =
      (first.payload as { data?: { __nodeId?: string } } | undefined)?.data?.__nodeId;
    const resumeValue = firstNode === "gate-b" ? { answer: "later" } : { approved: true };

    const r2 = await compiled.resume({
      threadId: "hitl-partial",
      resume: { [first.id]: resumeValue },
      onInterrupt: "fail",
    });
    expect(r2.status).toBe("interrupted");
    expect(r2.interrupts).toHaveLength(1);
    expect(r2.interrupts![0]!.id).not.toBe(first.id);

    const remaining = r2.interrupts![0]!;
    const remainingNode =
      (remaining.payload as { data?: { __nodeId?: string } } | undefined)?.data?.__nodeId;
    const remainingValue =
      remainingNode === "gate-b" ? { answer: "clarified" } : { approved: true };
    const r3 = await compiled.resume({
      threadId: "hitl-partial",
      resume: { [remaining.id]: remainingValue },
      onInterrupt: "fail",
    });
    expect(r3.status).toBe("completed");
  });
});

describe("ask_human tool", () => {
  function questionGraph(): GraphSpec {
    return {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "ask-human" },
      state: { channels: { answer: { type: "object" } } },
      nodes: [
        {
          id: "agent",
          type: "agent",
          provider: "mock",
          with: {
            prompt: "Need clarification",
            tools: [{ function: "ask_human" }],
            output: { to: "answer" },
          },
        },
      ],
      edges: [
        { from: "START", to: "agent" },
        { from: "agent", to: "END" },
      ],
      runtime: { checkpoint: { enabled: true, backend: "memory" } },
    } as unknown as GraphSpec;
  }

  it("retains the justification in the interrupt, checkpoint and run event", async () => {
    const events: FlowgraphEvent[] = [];
    const compiled = await compileGraph(questionGraph(), {
      providers: [mockProvider], sinks: [event => { events.push(event); }],
    });
    const r1 = await compiled.run({ threadId: "ask-t1", onInterrupt: "fail" });
    expect(r1.status).toBe("interrupted");
    const interrupt = {
      kind: "question", reason: "Need clarification",
      payload: { data: { justification: expect.any(String), __nodeId: "agent" } },
    };
    expect(r1.interrupts?.[0]).toMatchObject(interrupt);
    expect((await compiled.getState("ask-t1"))?.interrupts?.[0]).toMatchObject(interrupt);
    expect(events.find(event => event.type === "interrupt.raised")?.data).toMatchObject({ interrupts: [interrupt] });

    const r2 = await compiled.resume({
      threadId: "ask-t1",
      resume: { answer: "use option B" },
      onInterrupt: "fail",
    });
    expect(r2.status).toBe("completed");
    const out = r2.state["answer"] as { toolResults: Record<string, { answer: string }> };
    expect(out.toolResults["ask_human"]?.answer).toBe("use option B");
  });

  it("resumes an agent paused with the previous ask_human tool contract", async () => {
    const compiled = await compileGraph(questionGraph(), { providers: [mockProvider] });
    registerTool({ name: "ask_human", ...legacyAskHuman, handler: (args, ctx) => askHuman(args, ctx, true) });
    try {
      const raised = await compiled.run({ threadId: "legacy-ask" });
      expect(raised.status).toBe("interrupted");
      expect(raised.interrupts?.[0]?.payload).toMatchObject({ data: { question: "Need clarification" } });
      expect(raised.interrupts?.[0]?.payload).not.toHaveProperty("data.justification");
    } finally {
      registerTool(askHumanTool);
    }

    const result = await compiled.resume({ threadId: "legacy-ask", resume: { answer: "desktop" } });
    expect(result.status).toBe("completed");
    expect(result.state["answer"]).toMatchObject({ toolResults: { ask_human: { answer: "desktop" } } });
  });

  it("form mode validates resume against JSON Schema", async () => {
    const spec = hitlGraph("approve", {});
    spec.nodes[0]!.with = {
      mode: "form",
      message: "Fill in",
      schema: {
        type: "object",
        required: ["title"],
        properties: { title: { type: "string" } },
      },
      output: { to: "gateResult" },
    };
    const compiled = await compileGraph(spec, {});
    const r1 = await compiled.run({ threadId: "hitl-form", onInterrupt: "fail" });
    expect(r1.status).toBe("interrupted");
    expect(r1.interrupts?.[0]?.kind).toBe("form");

    const r2 = await compiled.resume({
      threadId: "hitl-form",
      resume: { title: "Epic" },
      onInterrupt: "fail",
    });
    expect(r2.status).toBe("completed");
    expect((r2.state["gateResult"] as { title: string }).title).toBe("Epic");
  });

  it("question mode renders a missing templated message as empty, not the word null", async () => {
    const spec = hitlGraph("question", {
      message: "{{ state.interview.question }}",
    });
    spec.state = {
      channels: {
        gateResult: { type: "object" },
        interview: { type: "object" },
      },
    };
    const compiled = await compileGraph(spec, {});
    const r1 = await compiled.run({ threadId: "hitl-null-msg", onInterrupt: "fail" });
    expect(r1.status).toBe("interrupted");
    expect(r1.interrupts?.[0]?.reason).toBe("");
    expect(r1.interrupts?.[0]?.reason).not.toBe("null");
  });

  it("review mode maps approve/request-changes and feedback", async () => {
    const spec = hitlGraph("approve", {});
    spec.nodes[0]!.with = {
      mode: "review",
      message: "Review the diff",
      diff: { before: "a", after: "b" },
      output: { to: "gateResult" },
    };
    const compiled = await compileGraph(spec, {});
    const r1 = await compiled.run({ threadId: "hitl-review", onInterrupt: "fail" });
    expect(r1.status).toBe("interrupted");
    expect(r1.interrupts?.[0]?.kind).toBe("review");
    const data = (r1.interrupts?.[0]?.payload as { data?: { diffStat?: string } }).data;
    expect(data?.diffStat).toBeTruthy();

    const r2 = await compiled.resume({
      threadId: "hitl-review",
      resume: { decision: "request-changes", feedback: "add tests" },
      onInterrupt: "fail",
    });
    expect(r2.status).toBe("completed");
    const out = r2.state["gateResult"] as { decision: string; feedback: string; approved: boolean };
    expect(out.decision).toBe("request-changes");
    expect(out.feedback).toBe("add tests");
    expect(out.approved).toBe(false);
  });

  describe("review diff payload", () => {
    const reviewData = async (withExtra: Record<string, unknown>, dir: string) => {
      const spec = hitlGraph("approve", {});
      spec.nodes[0]!.with = { mode: "review", message: "Review", output: { to: "gateResult" }, ...withExtra };
      const compiled = await compileGraph(spec, { workspace: dir });
      const r = await compiled.run({ threadId: `diff-${Math.random()}`, onInterrupt: "fail" });
      expect(r.status).toBe("interrupted");
      return (r.interrupts?.[0]?.payload as { data: Record<string, unknown> }).data;
    };
    const gitDir = () => {
      const dir = mkdtempSync(join(tmpdir(), "fg-hitl-diff-"));
      execFileSync("git", ["init", "-q"], { cwd: dir });
      return dir;
    };

    it("omits the diff when none is configured and the workspace has no changes", async () => {
      const dir = gitDir();
      try {
        const data = await reviewData({}, dir);
        expect(data).not.toHaveProperty("diff");
        expect(data).not.toHaveProperty("diffStat");
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });

    it("never serializes an undefined base", async () => {
      const dir = gitDir();
      try {
        const data = await reviewData({ diff: { cwd: "." } }, dir);
        const diff = data["diff"] as Record<string, unknown>;
        expect(diff).toMatchObject({ patch: "" });
        expect(diff).not.toHaveProperty("base");
        expect(JSON.stringify(data)).not.toContain('"lc"');
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });

    it("keeps a configured base", async () => {
      const dir = gitDir();
      try {
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"], { cwd: dir });
        const data = await reviewData({ diff: { base: "HEAD" } }, dir);
        expect(data["diff"]).toMatchObject({ base: "HEAD" });
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  });
});
