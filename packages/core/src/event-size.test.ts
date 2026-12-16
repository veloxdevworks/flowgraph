import { describe, expect, it } from "vitest";
import { limitEventSize, limitFieldSize, sizeLimitedSink, type FlowgraphEvent } from "./events.js";

const event = (type: FlowgraphEvent["type"], data: unknown): FlowgraphEvent => ({ id: "1", type, ts: "t", runId: "r", graph: "g", scope: {}, data, seq: 0 });

describe("event payload size policy", () => {
  it("turns a long string into a marker with a preview", () => {
    const out = limitFieldSize({ patch: "d".repeat(100), small: "ok" }, 20) as Record<string, unknown>;
    expect(out["patch"]).toEqual({ __truncated: true, originalBytes: 100, preview: "d".repeat(20) });
    expect(out["small"]).toBe("ok");
  });

  it("keeps the first items of a long array and ends it with a marker holding its length", () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ i, text: "row" }));
    const out = limitFieldSize({ rows }, 100) as { rows: unknown[] };
    expect(out.rows).toHaveLength(4);
    expect(out.rows.slice(0, 3)).toEqual(rows.slice(0, 3));
    expect(out.rows[3]).toEqual({ __truncated: true, originalBytes: Buffer.byteLength(JSON.stringify(rows)), length: 50, kept: 3 });
  });

  it("reaches fields nested in interrupt.raised and leaves other event types alone", () => {
    const raised = event("interrupt.raised", { interrupts: [{ id: "i", payload: { data: { diff: { patch: "p".repeat(500), files: 2 } } } }] });
    const limited = limitEventSize(raised, 50);
    const diff = (limited.data as { interrupts: Array<{ payload: { data: { diff: { patch: unknown; files: number } } } }> }).interrupts[0]!.payload.data.diff;
    expect(diff.patch).toMatchObject({ __truncated: true, originalBytes: 500 });
    expect(diff.files).toBe(2);
    // The event the bus holds is not changed.
    expect((raised.data as { interrupts: Array<{ payload: { data: { diff: { patch: string } } } }> }).interrupts[0]!.payload.data.diff.patch).toHaveLength(500);

    const log = event("log", { msg: "m".repeat(500) });
    expect(limitEventSize(log, 50)).toBe(log);
  });

  it("keeps everything when the cap is 0", () => {
    const end = event("run.end", { state: { big: "z".repeat(10_000) } });
    expect(limitEventSize(end, 0)).toBe(end);
    const seen: FlowgraphEvent[] = [];
    sizeLimitedSink((e) => { seen.push(e); }, 0)(end);
    expect(seen[0]).toBe(end);
  });
});
