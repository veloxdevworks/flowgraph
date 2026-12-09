import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createScopedMemory,
  defaultMemoryPolicy,
  rejectMemoryProposal,
  tupleForScope,
  undoMemoryWrite,
  MEMORY_REVIEW_RETENTION_MS,
  type MemoryWriteNotice,
} from "@flowgraph/core";
import { describeMemoryReviewConformance } from "@flowgraph/testing/memory-conformance";
import { openSqliteBackend, maybeSweep, type SqliteBackend } from "./index.js";

describeMemoryReviewConformance("sqlite", async () => {
  const b = await openSqliteBackend(":memory:");
  return { backend: b.memory, review: b.review, cleanup: () => b.close() };
});

const dirs: string[] = [];
const open: SqliteBackend[] = [];
afterEach(() => {
  for (const b of open.splice(0)) b.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmpDb(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "fg-review-"));
  dirs.push(d);
  return path.join(d, "c.db");
}
async function backend(p: string) {
  const b = await openSqliteBackend(p);
  open.push(b);
  return b;
}

const binding = { org: "acme", project: "p", graph: "g", user: "" };

describe("sqlite undo journal and review queue", () => {
  it("undoes a write after reopening the file", async () => {
    const p = tmpDb();
    const a = await backend(p);
    const notices: MemoryWriteNotice[] = [];
    const memory = createScopedMemory(a.memory, binding, defaultMemoryPolicy(), { onWrite: (w) => notices.push(w), review: a.review });
    await memory.put("graph", "k", "first", { attrs: { pinned: true } });
    await memory.put("graph", "k", "second");
    a.close();

    const b = await backend(p);
    const r = await undoMemoryWrite(b.memory, b.review.journal, notices[1]!.undoId!);
    expect(r.outcome).toBe("restored");
    const row = await b.memory.get(tupleForScope(binding, "graph"), "k");
    expect(row).toMatchObject({ value: "first", attrs: { pinned: true } });
    await expect(undoMemoryWrite(b.memory, b.review.journal, notices[0]!.undoId!)).rejects.toMatchObject({ code: "MEMORY_UNDO_CONFLICT" });
  });

  it("the periodic sweep drops old undo entries and resolved proposals, not pending ones", async () => {
    const b = await backend(tmpDb());
    const memory = createScopedMemory(b.memory, binding, defaultMemoryPolicy(), { review: b.review });
    await memory.put("graph", "k", 1);
    const keep = await memory.propose!("org", "put", "a", 1);
    const drop = await memory.propose!("org", "put", "b", 1);
    await rejectMemoryProposal(b.review.proposals, drop.id, "x");
    await maybeSweep(b.memory, 0, Date.now() + MEMORY_REVIEW_RETENTION_MS + 1000);
    expect(b.db.prepare(`SELECT COUNT(*) AS n FROM fg_memory_undo`).get()).toEqual({ n: 0 });
    expect((await b.review.proposals.list({ org: "acme" })).map((p) => p.id)).toEqual([keep.id]);
  });
});
