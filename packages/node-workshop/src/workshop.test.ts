import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { compileGraph } from "@flowgraph/core";
import type { GraphSpec } from "@flowgraph/spec";
import {
  WORKSHOP_MAX_PATCH_BYTES,
  WorkshopWithSchema,
  mapWorkshopResume,
  normalizeAgenda,
  type WorkshopContract,
} from "./index.js";

function workshopGraph(extra: Record<string, unknown> = {}): GraphSpec {
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "workshop-graph" },
    state: { channels: { brief: { type: "object" }, topic: { type: "string", default: "" } } },
    nodes: [
      {
        id: "feature-workshop",
        type: "workshop",
        with: {
          message: "Workshop the feature",
          agenda: ["scope", "risks"],
          schema: {
            type: "object",
            properties: { title: { type: "string" } },
            required: ["title"],
          },
          context: "{{ state.topic }}",
          facilitator: "Cover the agenda; do not skip risks.",
          fallback: "form",
          output: { to: "brief" },
          ...extra,
        },
      },
    ],
    edges: [
      { from: "START", to: "feature-workshop" },
      { from: "feature-workshop", to: "END" },
    ],
    runtime: { checkpoint: { enabled: true, backend: "memory" } },
  } as unknown as GraphSpec;
}

/** The routing documented for `allowPartial`; each branch stops at a gate that names it. */
function routedOnCompleteGraph(): GraphSpec {
  const gate = (id: string) => ({ id, type: "hitl", with: { mode: "approve", message: id } });
  const spec = workshopGraph({ allowPartial: true }) as unknown as {
    nodes: unknown[];
    edges: unknown[];
  };
  spec.nodes.push(gate("post"), gate("follow-up"));
  spec.edges = [
    { from: "START", to: "feature-workshop" },
    {
      from: "feature-workshop",
      branch: [{ when: "{{ state.brief.complete }}", to: "post" }, { default: true, to: "follow-up" }],
    },
    { from: "post", to: "END" },
    { from: "follow-up", to: "END" },
  ];
  return spec as unknown as GraphSpec;
}

describe("workshop allowPartial", () => {
  it("advertises allowPartial in the contract only when set", async () => {
    const on = await compileGraph(workshopGraph({ allowPartial: true }), {});
    const onData = (await on.run({ threadId: "ap-on", onInterrupt: "fail" })).interrupts?.[0]?.payload as {
      data: WorkshopContract;
    };
    expect(onData.data.allowPartial).toBe(true);
    const off = await compileGraph(workshopGraph(), {});
    const offData = (await off.run({ threadId: "ap-off", onInterrupt: "fail" })).interrupts?.[0]?.payload as {
      data: WorkshopContract;
    };
    expect(offData.data.allowPartial).toBeUndefined();
  });

  it("routes an unfinished session on complete", async () => {
    const compiled = await compileGraph(routedOnCompleteGraph(), {});
    await compiled.run({ threadId: "ap-1", onInterrupt: "fail" });
    const r = await compiled.resume({
      threadId: "ap-1",
      resume: { output: {}, transcript: [{ role: "user", text: "out of time" }], endedReason: "timeout" },
      onInterrupt: "fail",
    });
    expect(r.interrupts?.[0]?.reason).toBe("follow-up");
    expect((r.state["brief"] as { complete: boolean }).complete).toBe(false);
  });

  it("routes a finished session on complete, even when it ended early", async () => {
    const compiled = await compileGraph(routedOnCompleteGraph(), {});
    await compiled.run({ threadId: "ap-2", onInterrupt: "fail" });
    const r = await compiled.resume({
      threadId: "ap-2",
      resume: { output: { title: "SSO" }, endedReason: "human_ended" },
      onInterrupt: "fail",
    });
    expect(r.interrupts?.[0]?.reason).toBe("post");
    expect((r.state["brief"] as { complete: boolean }).complete).toBe(true);
  });

  it("re-prompts an unfinished session when the node does not allow it", async () => {
    const compiled = await compileGraph(workshopGraph(), {});
    await compiled.run({ threadId: "ap-3", onInterrupt: "fail" });
    const r = await compiled.resume({
      threadId: "ap-3",
      resume: { output: {}, endedReason: "timeout" },
      onInterrupt: "fail",
    });
    expect(r.status).toBe("interrupted");
    expect(r.interrupts?.[0]?.validationError).toMatch(/must have required property 'title'/);
  });
});

describe("normalizeAgenda", () => {
  it("slugs string items and preserves object ids", () => {
    expect(normalizeAgenda(["Scope", { id: "risks", title: "Risks", description: "what could go wrong" }])).toEqual([
      { id: "scope", title: "Scope" },
      { id: "risks", title: "Risks", description: "what could go wrong" },
    ]);
  });
});

describe("mapWorkshopResume", () => {
  const schema = {
    type: "object",
    properties: { title: { type: "string" } },
    required: ["title"],
  };

  it("accepts a wrapped resume payload", () => {
    const result = mapWorkshopResume(
      {
        output: { title: "SSO" },
        transcript: [{ role: "user", text: "hi" }],
        coverage: { scope: true },
        endedReason: "completed",
      },
      { schema, nodeId: "w" },
    );
    expect(result.output.title).toBe("SSO");
    expect(result.transcript).toHaveLength(1);
    expect(result.coverage).toEqual({ scope: true });
    expect(result.endedReason).toBe("completed");
  });

  it("treats a bare output object as the contract (CLI convenience)", () => {
    const result = mapWorkshopResume({ title: "SSO" }, { schema, nodeId: "w" });
    expect(result.output).toEqual({ title: "SSO" });
    expect(result.endedReason).toBe("completed");
  });

  it("rejects non-object resumes instead of mapping them to {}", () => {
    expect(() => mapWorkshopResume("SSO please", { nodeId: "w" })).toThrow(/must be an object.*got string/);
    expect(() => mapWorkshopResume(null, { nodeId: "w" })).toThrow(/got null/);
    expect(() => mapWorkshopResume([{ title: "x" }], { nodeId: "w" })).toThrow(/got array/);
    expect(() => mapWorkshopResume({ output: "SSO" }, { nodeId: "w" })).toThrow(/"output" must be an object/);
  });

  it("rejects output fields mixed with meta keys instead of dropping them", () => {
    expect(() => mapWorkshopResume({ title: "SSO", transcript: [] }, { nodeId: "w" })).toThrow(
      /mixes output fields with "transcript"/,
    );
    expect(() => mapWorkshopResume({ output: { title: "SSO" }, title: "dup" }, { nodeId: "w" })).toThrow(
      /unexpected top-level key\(s\) "title"/,
    );
  });

  it("validates meta field types", () => {
    expect(() => mapWorkshopResume({ output: { title: "a" }, transcript: "hi" }, { schema, nodeId: "w" })).toThrow(
      /"transcript" must be an array/,
    );
    expect(() => mapWorkshopResume({ output: { title: "a" }, coverage: [] }, { schema, nodeId: "w" })).toThrow(
      /"coverage" must be an object/,
    );
  });

  it("allows meta-only resumes (e.g. an ended session) when the schema permits", () => {
    const r = mapWorkshopResume({ transcript: [], endedReason: "timeout" }, { nodeId: "w" });
    expect(r.output).toEqual({});
    expect(r.endedReason).toBe("timeout");
  });

  it("rejects missing required fields", () => {
    expect(() => mapWorkshopResume({ output: {} }, { schema, nodeId: "w" })).toThrow(
      /must have required property 'title'/,
    );
  });

  it("marks a whole output complete", () => {
    const r = mapWorkshopResume({ output: { title: "SSO" } }, { schema, nodeId: "w" });
    expect(r.complete).toBe(true);
  });

  it("rejects an unfinished output that ended early unless the node allows it", () => {
    for (const endedReason of ["human_ended", "timeout", "skipped"]) {
      expect(() => mapWorkshopResume({ output: {}, endedReason }, { schema, nodeId: "w" })).toThrow(
        /must have required property 'title'/,
      );
    }
  });

  it("accepts an unfinished output that ended early with allowPartial, marked incomplete", () => {
    const r = mapWorkshopResume(
      { output: {}, endedReason: "timeout" },
      { schema, nodeId: "w", allowPartial: true },
    );
    expect(r.complete).toBe(false);
    expect(r.endedReason).toBe("timeout");
  });

  it("does not let allowPartial excuse a session reported as completed", () => {
    for (const resume of [{ output: {}, endedReason: "completed" }, { output: {}, endedReason: "form" }, { output: {} }]) {
      expect(() => mapWorkshopResume(resume, { schema, nodeId: "w", allowPartial: true })).toThrow(
        /must have required property 'title'/,
      );
    }
  });

  it("still checks property types on a partial output", () => {
    expect(() =>
      mapWorkshopResume(
        { output: { title: 7 }, endedReason: "human_ended" },
        { schema, nodeId: "w", allowPartial: true },
      ),
    ).toThrow(/\/title must be string/);
  });
});

describe("workshop node", () => {
  it("interrupts with kind workshop and a session contract", async () => {
    const compiled = await compileGraph(workshopGraph(), {});
    const r1 = await compiled.run({
      threadId: "ws-1",
      input: { topic: "auth" },
      onInterrupt: "fail",
    });
    expect(r1.status).toBe("interrupted");
    expect(r1.interrupts?.[0]?.kind).toBe("workshop");
    expect(r1.interrupts?.[0]?.reason).toBe("Workshop the feature");
    const data = (r1.interrupts?.[0]?.payload as { data?: Record<string, unknown> })?.data;
    expect(data?.["mode"]).toBe("workshop");
    expect(data?.["agenda"]).toEqual([
      { id: "scope", title: "scope" },
      { id: "risks", title: "risks" },
    ]);
    expect(data?.["context"]).toBe("auth");
    expect(data?.["fallback"]).toBe("form");
    expect((data?.["schema"] as { required?: string[] })?.required).toContain("title");
  });

  it("emits artifactRefs and reports diff failures on diff.error, not diffStat", async () => {
    const compiled = await compileGraph(
      workshopGraph({ artifacts: ["docs/{{ state.topic }}.md"], diff: { cwd: os.tmpdir(), base: "--output=/tmp/x" } }),
      {},
    );
    const r1 = await compiled.run({ threadId: "ws-contract", input: { topic: "auth" }, onInterrupt: "fail" });
    const data = (r1.interrupts?.[0]?.payload as { data?: WorkshopContract })?.data;
    expect(data?.artifactRefs).toEqual(["docs/auth.md"]);
    expect(data?.diffStat).toBeUndefined();
    expect(data?.diff).toMatchObject({ error: expect.stringMatching(/must not start with "-"/) });
  });

  it("caps very large git patches in the checkpointed payload", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fg-ws-diff-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    git("init", "-q");
    fs.writeFileSync(path.join(dir, "big.txt"), "a\n");
    git("add", "big.txt");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
    fs.writeFileSync(path.join(dir, "big.txt"), "x".repeat(100) + "\n".repeat(1) + "y\n".repeat(WORKSHOP_MAX_PATCH_BYTES));
    const compiled = await compileGraph(workshopGraph({ diff: { cwd: dir } }), {});
    const r1 = await compiled.run({ threadId: "ws-bigdiff", onInterrupt: "fail" });
    const data = (r1.interrupts?.[0]?.payload as { data?: WorkshopContract })?.data;
    const diff = data?.diff as { patch: string; truncated?: boolean };
    expect(diff.truncated).toBe(true);
    expect(Buffer.byteLength(diff.patch, "utf8")).toBeLessThanOrEqual(WORKSHOP_MAX_PATCH_BYTES);
    expect(typeof data?.diffStat).toBe("string");
  });

  it("resumes with a validated output and writes state", async () => {
    const compiled = await compileGraph(workshopGraph(), {});
    await compiled.run({ threadId: "ws-2", onInterrupt: "fail" });
    const r2 = await compiled.resume({
      threadId: "ws-2",
      resume: {
        output: { title: "SSO login" },
        transcript: [{ role: "assistant", text: "What is the scope?" }],
        coverage: { scope: true, risks: false },
        endedReason: "completed",
      },
      onInterrupt: "fail",
    });
    expect(r2.status).toBe("completed");
    const brief = r2.state["brief"] as {
      output: { title: string };
      endedReason: string;
    };
    expect(brief.output.title).toBe("SSO login");
    expect(brief.endedReason).toBe("completed");
  });

  it("accepts a bare JSON object on resume (headless / CI)", async () => {
    const compiled = await compileGraph(workshopGraph(), {});
    await compiled.run({ threadId: "ws-3", onInterrupt: "fail" });
    const r2 = await compiled.resume({
      threadId: "ws-3",
      resume: { title: "Billing credits" },
      onInterrupt: "fail",
    });
    expect(r2.status).toBe("completed");
    expect((r2.state["brief"] as { output: { title: string } }).output.title).toBe("Billing credits");
  });

  it("re-prompts with the validation error when resume output fails the schema", async () => {
    const compiled = await compileGraph(workshopGraph(), {});
    await compiled.run({ threadId: "ws-4", onInterrupt: "fail" });
    const r2 = await compiled.resume({
      threadId: "ws-4",
      resume: { output: { title: 12 } },
      onInterrupt: "fail",
    });
    expect(r2.status).toBe("interrupted");
    expect(r2.interrupts?.[0]?.kind).toBe("workshop");
    expect(r2.interrupts?.[0]?.validationError).toContain("/title must be string");
    expect(r2.interrupts?.[0]).toMatchObject({ attempt: 1, maxAttempts: 3 });
    expect(r2.interrupts?.[0]?.exhausted).toBeUndefined();
  });
});

describe("workshop requireCoverage and transcript omit", () => {
  const schema = { type: "object", properties: { title: { type: "string" } }, required: ["title"] };
  const agenda = [{ id: "scope", title: "scope" }, { id: "risks", title: "risks" }];

  it("rejects a completed resume with uncovered agenda items", () => {
    expect(() =>
      mapWorkshopResume(
        { output: { title: "a" }, coverage: { scope: true } },
        { schema, nodeId: "w", agenda, requireCoverage: true },
      ),
    ).toThrow(/agenda item\(s\) not covered: risks/);
  });

  it("accepts when covered, and ignores coverage when the option is off", () => {
    const covered = mapWorkshopResume(
      { output: { title: "a" }, coverage: { scope: true, risks: true } },
      { schema, nodeId: "w", agenda, requireCoverage: true },
    );
    expect(covered.complete).toBe(true);
    expect(() => mapWorkshopResume({ output: { title: "a" } }, { schema, nodeId: "w", agenda })).not.toThrow();
  });

  it("accepts a partial early end with allowPartial despite uncovered items", () => {
    const r = mapWorkshopResume(
      { output: { title: "a" }, endedReason: "timeout" },
      { schema, nodeId: "w", agenda, requireCoverage: true, allowPartial: true },
    );
    expect(r.complete).toBe(false);
  });

  it("still errors on non-object coverage", () => {
    expect(() =>
      mapWorkshopResume({ output: { title: "a" }, coverage: "yes" }, { schema, nodeId: "w", agenda, requireCoverage: true }),
    ).toThrow(/"coverage" must be an object/);
  });

  it("advertises requireCoverage in the contract only when set", async () => {
    const on = await compileGraph(workshopGraph({ requireCoverage: true }), {});
    const d = (await on.run({ threadId: "rc-on", onInterrupt: "fail" })).interrupts?.[0]?.payload as {
      data: WorkshopContract;
    };
    expect(d.data.requireCoverage).toBe(true);
    const off = await compileGraph(workshopGraph(), {});
    const o = (await off.run({ threadId: "rc-off", onInterrupt: "fail" })).interrupts?.[0]?.payload as {
      data: WorkshopContract;
    };
    expect(o.data.requireCoverage).toBeUndefined();
  });

  it("end to end: re-prompts on uncovered items, then accepts; transcript omitted from state and event", async () => {
    const compiled = await compileGraph(
      workshopGraph({ requireCoverage: true, allowPartial: true, transcript: "omit" }),
      {},
    );
    await compiled.run({ threadId: "e2e-1", onInterrupt: "fail" });
    const transcript = [{ role: "user", text: "hello" }];
    const r2 = await compiled.resume({
      threadId: "e2e-1",
      resume: { output: { title: "SSO" }, transcript, coverage: { scope: true }, endedReason: "completed" },
      onInterrupt: "fail",
    });
    expect(r2.status).toBe("interrupted");
    expect(r2.interrupts?.[0]?.validationError).toMatch(/agenda item\(s\) not covered: risks/);
    const events: { type: string }[] = [];
    const r3 = await compiled.resume({
      threadId: "e2e-1",
      resume: { output: { title: "SSO" }, transcript, coverage: { scope: true, risks: true }, endedReason: "completed" },
      onInterrupt: "fail",
      sinks: [(e) => void events.push(e)],
    });
    expect(r3.status).toBe("completed");
    expect(r3.state["brief"]).toEqual({
      output: { title: "SSO" },
      coverage: { scope: true, risks: true },
      endedReason: "completed",
      complete: true,
    });
    const outs = events.filter((e) => e.type === "node.output");
    expect(outs.length).toBeGreaterThan(0);
    expect(JSON.stringify(outs)).not.toContain("hello");
    expect(JSON.stringify(outs)).toContain("SSO");
  });

  it("end to end: a partial early end is accepted and marked incomplete; default keeps the transcript", async () => {
    const omit = await compileGraph(workshopGraph({ requireCoverage: true, allowPartial: true, transcript: "omit" }), {});
    await omit.run({ threadId: "e2e-2", onInterrupt: "fail" });
    const r = await omit.resume({
      threadId: "e2e-2",
      resume: { output: {}, transcript: [{ role: "user", text: "x" }], endedReason: "human_ended" },
      onInterrupt: "fail",
    });
    expect(r.status).toBe("completed");
    const brief = r.state["brief"] as Record<string, unknown>;
    expect(brief["complete"]).toBe(false);
    expect(brief).not.toHaveProperty("transcript");

    const keep = await compileGraph(workshopGraph(), {});
    await keep.run({ threadId: "e2e-3", onInterrupt: "fail" });
    const k = await keep.resume({
      threadId: "e2e-3",
      resume: { output: { title: "a" }, transcript: [{ role: "user", text: "x" }] },
      onInterrupt: "fail",
    });
    expect((k.state["brief"] as { transcript: unknown[] }).transcript).toHaveLength(1);
  });
});

describe("workshop templated agenda", () => {
  /** A graph whose agenda comes from run input (`{{ input.questions }}` resolves to the typed array). */
  function templated(agenda: unknown, extra: Record<string, unknown> = {}): GraphSpec {
    const spec = workshopGraph({ agenda, ...extra }) as unknown as {
      state: { channels: Record<string, unknown> };
    };
    spec.state.channels["questions"] = { type: "array" };
    spec.state.channels["note"] = { type: "string", default: "" };
    return spec as unknown as GraphSpec;
  }
  const dataOf = (r: { interrupts?: Array<{ payload?: unknown }> | undefined }) =>
    (r.interrupts?.[0]?.payload as { data?: WorkshopContract })?.data;

  it("renders a whole-value template into the interrupt agenda", async () => {
    const compiled = await compileGraph(templated("{{ state.questions }}"), {});
    const r1 = await compiled.run({
      threadId: "ws-tpl-1",
      input: { questions: ["Who is the user?", { id: "risk", title: "Risks", description: "what breaks" }] },
      onInterrupt: "fail",
    });
    expect(r1.status).toBe("interrupted");
    expect(dataOf(r1)?.agenda).toEqual([
      { id: "who-is-the-user", title: "Who is the user?" },
      { id: "risk", title: "Risks", description: "what breaks" },
    ]);
  });

  it("applies requireCoverage to the rendered list", async () => {
    const compiled = await compileGraph(templated("{{ state.questions }}", { requireCoverage: true }), {});
    await compiled.run({ threadId: "ws-tpl-2", input: { questions: ["alpha", "beta"] }, onInterrupt: "fail" });
    const r2 = await compiled.resume({
      threadId: "ws-tpl-2",
      resume: { output: { title: "t" }, coverage: { alpha: true }, endedReason: "completed" },
      onInterrupt: "fail",
    });
    expect(r2.status).toBe("interrupted");
    expect(r2.interrupts?.[0]?.validationError).toMatch(/agenda item\(s\) not covered: beta/);
    const r3 = await compiled.resume({
      threadId: "ws-tpl-2",
      resume: { output: { title: "t" }, coverage: { alpha: true, beta: true }, endedReason: "completed" },
      onInterrupt: "fail",
    });
    expect(r3.status).toBe("completed");
  });

  it("still renders templates inside a literal array", async () => {
    const compiled = await compileGraph(templated(["{{ state.note }} first", "second"]), {});
    const r1 = await compiled.run({ threadId: "ws-tpl-3", input: { note: "hello" }, onInterrupt: "fail" });
    expect(dataOf(r1)?.agenda.map((a) => a.title)).toEqual(["hello first", "second"]);
  });

  it("fails the node when the template does not render to a non-empty array", async () => {
    for (const [name, input] of [
      ["a string", { note: "not a list" }],
      ["an empty array", { questions: [] }],
      ["an array with a number", { questions: [3] }],
    ] as const) {
      const expr = name === "a string" ? "{{ state.note }}" : "{{ state.questions }}";
      const compiled = await compileGraph(templated(expr), {});
      const r = await compiled.run({ threadId: `ws-tpl-bad-${name}`, input, onInterrupt: "fail" });
      expect(r.status, name).toBe("error");
      expect(r.error?.message, name).toContain('workshop node "feature-workshop" agenda');
    }
  });

  it("rejects a template with text around the {{ }} at schema time", () => {
    const parse = (agenda: unknown) => WorkshopWithSchema.safeParse({ agenda });
    expect(parse("{{ state.questions }}").success).toBe(true);
    expect(parse("  {{ state.questions }}  ").success).toBe(true);
    expect(parse("Questions: {{ state.questions }}").success).toBe(false);
    expect(parse("{{ state.a }}{{ state.b }}").success).toBe(false);
    expect(parse("just text").success).toBe(false);
    expect(parse(["a", "b"]).success).toBe(true);
  });
});

describe("workshop facilitatorModel", () => {
  const dataOf = (r: { interrupts?: Array<{ payload?: unknown }> | undefined }) =>
    (r.interrupts?.[0]?.payload as { data?: WorkshopContract })?.data;

  it("is copied onto the interrupt payload and not called", async () => {
    const compiled = await compileGraph(
      workshopGraph({ facilitatorModel: { provider: "anthropic", model: "claude-x" } }),
      {},
    );
    const r1 = await compiled.run({ threadId: "ws-fm-1", onInterrupt: "fail" });
    expect(r1.status).toBe("interrupted");
    expect(dataOf(r1)?.facilitatorModel).toEqual({ provider: "anthropic", model: "claude-x" });
    // survives a re-prompt so a client that reconnects still sees it
    const r2 = await compiled.resume({ threadId: "ws-fm-1", resume: { output: { title: 1 } }, onInterrupt: "fail" });
    expect(dataOf(r2)?.facilitatorModel).toEqual({ provider: "anthropic", model: "claude-x" });
  });

  it("renders templates in the model fields", async () => {
    const compiled = await compileGraph(
      workshopGraph({ facilitatorModel: { provider: "openai", model: "{{ state.topic }}" } }),
      {},
    );
    const r1 = await compiled.run({ threadId: "ws-fm-2", input: { topic: "gpt-x" }, onInterrupt: "fail" });
    expect(dataOf(r1)?.facilitatorModel).toEqual({ provider: "openai", model: "gpt-x" });
  });

  it("fails the node when a template renders to something other than a non-empty string", async () => {
    const compiled = await compileGraph(
      workshopGraph({ facilitatorModel: { provider: "openai", model: "{{ state.questions }}" } }),
      {},
    );
    const r = await compiled.run({ threadId: "ws-fm-bad", input: { questions: [1] }, onInterrupt: "fail" });
    expect(r.status).toBe("error");
    expect(r.error?.message).toContain('workshop node "feature-workshop" facilitatorModel');
  });

  it("is absent from the payload when the graph does not declare it", async () => {
    const compiled = await compileGraph(workshopGraph(), {});
    const r1 = await compiled.run({ threadId: "ws-fm-3", onInterrupt: "fail" });
    expect(dataOf(r1)).not.toHaveProperty("facilitatorModel");
  });

  it("rejects an incomplete or key-carrying declaration at schema time", () => {
    const parse = (facilitatorModel: unknown) => WorkshopWithSchema.safeParse({ facilitatorModel });
    expect(parse({ provider: "xai", model: "grok" }).success).toBe(true);
    expect(parse({ provider: "xai" }).success).toBe(false);
    expect(parse({ provider: "xai", model: "" }).success).toBe(false);
    expect(parse({ provider: "xai", model: "grok", apiKey: "sk-secret" }).success).toBe(false);
  });
});
