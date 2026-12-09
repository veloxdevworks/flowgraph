import { describe, it, expect } from "vitest";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "../compiler.js";
import { createScriptedProvider } from "../providers/index.js";
import type { AgentRequest, ProviderRunContext } from "../providers/types.js";
import {
  approveMemoryProposal,
  createInMemoryMemoryBackend,
  createInMemoryReviewStore,
  createScopedMemory,
  defaultMemoryPolicy,
  rejectMemoryProposal,
  sweepMemoryReview,
  tupleForScope,
  undoMemoryWrite,
  MEMORY_REVIEW_RETENTION_MS,
  type MemoryIdentity,
  type MemoryWriteNotice,
} from "./index.js";

const binding = { org: "acme", project: "p", graph: "g", user: "" };

function setup() {
  const backend = createInMemoryMemoryBackend();
  const review = createInMemoryReviewStore();
  const notices: MemoryWriteNotice[] = [];
  const memory = createScopedMemory(backend, binding, defaultMemoryPolicy(), { onWrite: (w) => notices.push(w), review });
  return { backend, review, notices, memory };
}

describe("undo journal", () => {
  it("gives every committed write an undo id that puts the item back", async () => {
    const { backend, review, notices, memory } = setup();
    await memory.put("graph", "k", { a: 1 }, { attrs: { tag: "x" } });
    await memory.patch("graph", "k", { b: 2 });
    expect(notices.map((n) => typeof n.undoId)).toEqual(["string", "string"]);

    // Undo the patch: the earlier value and attrs return.
    const r = await undoMemoryWrite(backend, review.journal, notices[1]!.undoId!);
    expect(r).toMatchObject({ outcome: "restored", key: "k", scope: "graph" });
    const row = await backend.get(tupleForScope(binding, "graph"), "k");
    expect(row?.value).toEqual({ a: 1 });
    expect(row?.attrs).toEqual({ tag: "x" });
    // An entry is used once.
    await expect(undoMemoryWrite(backend, review.journal, notices[1]!.undoId!)).rejects.toMatchObject({ code: "MEMORY_UNDO_NOT_FOUND" });
  });

  it("undoing a create deletes the item, and undoing a delete restores it", async () => {
    const { backend, review, notices, memory } = setup();
    await memory.put("project", "made", 1);
    expect((await undoMemoryWrite(backend, review.journal, notices[0]!.undoId!)).outcome).toBe("deleted");
    expect(await backend.get(tupleForScope(binding, "project"), "made")).toBeNull();

    await memory.put("org", "gone", "keep me");
    await memory.delete("org", "gone");
    expect((await undoMemoryWrite(backend, review.journal, notices.at(-1)!.undoId!)).outcome).toBe("restored");
    expect((await backend.get(tupleForScope(binding, "org"), "gone"))?.value).toBe("keep me");
  });

  it("refuses to undo over a later write", async () => {
    const { backend, review, notices, memory } = setup();
    await memory.put("graph", "k", 1);
    await memory.put("graph", "k", 2);
    await expect(undoMemoryWrite(backend, review.journal, notices[0]!.undoId!)).rejects.toMatchObject({ code: "MEMORY_UNDO_CONFLICT" });
    expect((await backend.get(tupleForScope(binding, "graph"), "k"))?.value).toBe(2);
  });

  it("sweeps entries past the retention window", async () => {
    const { review, notices, memory } = setup();
    await memory.put("graph", "k", 1);
    expect(await sweepMemoryReview(review, Date.now() + MEMORY_REVIEW_RETENTION_MS + 1000)).toBe(1);
    expect(await review.journal.get(notices[0]!.undoId!)).toBeUndefined();
  });

  it("without a journal, writes carry no undo id", async () => {
    const notices: MemoryWriteNotice[] = [];
    const memory = createScopedMemory(createInMemoryMemoryBackend(), binding, defaultMemoryPolicy(), { onWrite: (w) => notices.push(w) });
    await memory.put("graph", "k", 1);
    expect(notices[0]!.undoId).toBeUndefined();
  });
});

describe("org proposals", () => {
  it("approve applies the write once; reject writes nothing", async () => {
    const { backend, review, memory } = setup();
    const a = await memory.propose!("org", "put", "style", "Use British spelling");
    const b = await memory.propose!("org", "put", "bad", "nope");
    expect((await review.proposals.list({ org: "acme", status: "pending" })).map((p) => p.key).sort()).toEqual(["bad", "style"]);
    expect(await backend.get(tupleForScope(binding, "org"), "style")).toBeNull();

    await approveMemoryProposal(backend, review.proposals, a.id, "reviewer@acme");
    expect((await backend.get(tupleForScope(binding, "org"), "style"))?.value).toBe("Use British spelling");
    await expect(approveMemoryProposal(backend, review.proposals, a.id, "reviewer@acme")).rejects.toMatchObject({ code: "MEMORY_PROPOSAL_NOT_FOUND" });

    expect((await rejectMemoryProposal(review.proposals, b.id, "reviewer@acme")).status).toBe("rejected");
    expect(await backend.get(tupleForScope(binding, "org"), "bad")).toBeNull();
    expect(await review.proposals.list({ org: "acme", status: "pending" })).toEqual([]);
  });

  it("a rejection racing an approval's write can't leave the value live", async () => {
    const { backend, review, memory } = setup();
    const a = await memory.propose!("org", "put", "style", "Use British spelling");
    let rejection: Promise<unknown> | undefined;
    const racing: typeof backend = Object.assign(Object.create(backend) as typeof backend, {
      write: async (op: Parameters<typeof backend.write>[0]) => {
        // The reviewer clicks Reject while the approval is writing.
        rejection = rejectMemoryProposal(review.proposals, a.id, "other@acme").catch((e: unknown) => e);
        await rejection;
        return backend.write(op);
      },
    });
    const approved = await approveMemoryProposal(racing, review.proposals, a.id, "reviewer@acme");
    expect(approved.status).toBe("approved");
    expect(await rejection).toMatchObject({ code: "MEMORY_PROPOSAL_NOT_FOUND" });
    expect((await review.proposals.get(a.id))?.status).toBe("approved");
    expect((await backend.get(tupleForScope(binding, "org"), "style"))?.value).toBe("Use British spelling");
  });

  it("a rejection that wins first means the approval writes nothing", async () => {
    const { backend, review, memory } = setup();
    const a = await memory.propose!("org", "put", "style", "Use British spelling");
    await rejectMemoryProposal(review.proposals, a.id, "other@acme");
    await expect(approveMemoryProposal(backend, review.proposals, a.id, "reviewer@acme")).rejects.toMatchObject({ code: "MEMORY_PROPOSAL_NOT_FOUND" });
    expect(await backend.get(tupleForScope(binding, "org"), "style")).toBeNull();
  });

  it("a failed write puts the proposal back to pending so it can be approved again", async () => {
    const { backend, review, memory } = setup();
    const a = await memory.propose!("org", "put", "style", "Use British spelling");
    const failing: typeof backend = Object.assign(Object.create(backend) as typeof backend, { write: async () => { throw new Error("disk full"); } });
    await expect(approveMemoryProposal(failing, review.proposals, a.id, "reviewer@acme")).rejects.toThrow("disk full");
    expect((await review.proposals.get(a.id))?.status).toBe("pending");
    await approveMemoryProposal(backend, review.proposals, a.id, "reviewer@acme");
    expect((await backend.get(tupleForScope(binding, "org"), "style"))?.value).toBe("Use British spelling");
  });

  it("refuses to queue a credential", async () => {
    const { memory } = setup();
    await expect(memory.propose!("org", "put", "k", "ghp_" + "a".repeat(36))).rejects.toMatchObject({ code: "MEMORY_SECRET_DETECTED" });
  });
});

describe("agent tools with a review store", () => {
  const identity: MemoryIdentity = { org: "acme", project: "github.com/acme/ops" };
  function recorder(act: (req: AgentRequest, ctx: ProviderRunContext) => Promise<unknown>) {
    return createScriptedProvider("rec", async (req, ctx) => ({ output: (await act(req, ctx)) ?? { ok: true }, stopReason: "done" }));
  }
  const spec = {
    metadata: { name: "review-flow" },
    state: { channels: { answer: { type: "object" } } },
    nodes: [
      {
        id: "triage",
        type: "agent",
        provider: "rec",
        with: { output: { to: "answer" }, prompt: "go", memory: { agentWrites: { scopes: ["org", "graph"], forget: true } } },
      },
    ],
    edges: [
      { from: "START", to: "triage" },
      { from: "triage", to: "END" },
    ],
    runtime: { checkpoint: { enabled: false }, memory: {} },
  } as unknown as GraphSpec;

  it("queues org writes for review, applies graph writes with an undo id", async () => {
    const backend = createInMemoryMemoryBackend();
    const review = createInMemoryReviewStore();
    const results: unknown[] = [];
    const provider = recorder(async (_req, ctx) => {
      results.push(await ctx.invokeTool("remember", { scope: "org", key: "tone", value: "friendly" }));
      results.push(await ctx.invokeTool("remember", { scope: "graph", key: "seen", value: 1 }));
      results.push(await ctx.invokeTool("forget", { scope: "org", key: "tone" }));
      return { ok: true };
    });
    const c = await compileGraph(spec, { providers: [provider], memory: { backend, identity, review } });
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    c.events.subscribe((e) => {
      if (e.type.startsWith("memory.")) events.push({ type: e.type, data: e.data as Record<string, unknown> });
    });
    expect((await c.run({})).status).toBe("completed");
    expect(results[0]).toMatchObject({ ok: true, proposed: true, key: "agent/tone" });
    expect(results[1]).toMatchObject({ ok: true, scope: "graph" });
    // Nothing is stored in org scope yet, so the forget has nothing to remove.
    expect(results[2]).toMatchObject({ ok: true, deleted: false });
    const pending = await review.proposals.list({ org: "acme", status: "pending" });
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ key: "agent/tone", kind: "put", value: "friendly", nodeId: "triage" });
    expect(pending[0]!.runId).toMatch(/^run-/);
    expect(events.map((e) => e.type)).toEqual(["memory.proposal", "memory.write"]);
    expect(typeof events[1]!.data["undoId"]).toBe("string");
  });
});
