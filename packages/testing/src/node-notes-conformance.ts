/**
 * Node notes (`with.memory.node`) end to end over a memory backend: real files,
 * real graphs, a scripted provider. Every backend must behave the same,
 * including one reached over HTTP.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  compileGraph,
  createInMemoryReviewStore,
  defineProvider,
  FlowgraphMemorySaver,
  hashToolFiles,
  listNodeNotes,
  registerTool,
  undoMemoryWrite,
  type FlowgraphEvent,
  type GraphSpec,
  type MemoryBackend,
  type NodeNote,
  type ToolHashes,
} from "@flowgraph/core";
import type { MemoryBackendHarness } from "./memory-conformance.js";

/** One scripted agent action. */
type Step =
  | { save: { name: string; note: string; about?: string[] } }
  | { hold: true }
  | { failOnce: true }
  | { fail: true }
  | { do: () => Promise<void> };

const OVERLAY = "print('overlay')\n";
const TOOLS = { overlay: ["scripts/overlay.py", "scripts/lib/**"], color: ["scripts/color.py"] };

export function describeNodeNotesConformance(name: string, open: () => Promise<MemoryBackendHarness>): void {
  describe(`node notes: ${name}`, () => {
    const dirs: string[] = [];
    beforeAll(() => {
      registerTool({ name: "notesHold", description: "pause for a person", handler: async (_a, ctx) => ctx.interrupt({ reason: "hold" }) });
    });
    afterAll(async () => {
      for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
    });

    async function checkout(): Promise<string> {
      const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fg-notes-")));
      dirs.push(dir);
      await fs.mkdir(path.join(dir, "scripts/lib"), { recursive: true });
      await fs.writeFile(path.join(dir, "scripts/overlay.py"), OVERLAY);
      await fs.writeFile(path.join(dir, "scripts/lib/grid.py"), "GRID = 16\n");
      await fs.writeFile(path.join(dir, "scripts/color.py"), "print('color')\n");
      return dir;
    }

    async function setup(over: { node?: Record<string, unknown>; map?: number; workspaceInput?: boolean } = {}) {
      const h = await open();
      const dir = await checkout();
      // Unique per test: some harnesses share one database.
      const project = `p-${randomUUID().slice(0, 8)}`;
      const identity = { org: "acme", project, user: "dev@acme.test" };
      const requests: Array<{ system: string; tools: string[] }> = [];
      const results: unknown[] = [];
      const events: FlowgraphEvent[] = [];
      let script: (call: number) => Step[] = () => [];
      let calls = 0;
      let failed = false;
      const provider = defineProvider({
        name: "notes-script",
        capabilities: { toolCalling: true, structuredOutput: false, streaming: false },
        async run(req, ctx) {
          requests.push({ system: req.system ?? "", tools: req.tools.map((t) => t.name) });
          for (const s of script(calls++)) {
            if ("save" in s) results.push(await ctx.invokeTool("save_note", s.save));
            else if ("hold" in s) await ctx.invokeTool("notesHold", {});
            else if ("do" in s) await s.do();
            else if ("fail" in s) throw Object.assign(new Error("gave up"), { retryable: false });
            else if (!failed) {
              failed = true;
              throw Object.assign(new Error("overloaded"), { retryable: true });
            }
          }
          return { output: "ok", stopReason: "done" };
        },
      });
      const agent = {
        id: "a",
        type: "agent",
        provider: "notes-script",
        ...(over.workspaceInput ? { workspace: "{{ state.dir }}" } : {}),
        retry: { maxAttempts: 2, initialIntervalMs: 1 },
        with: { prompt: "go", tools: [{ function: "notesHold" }], memory: { node: over.node ?? { key: "hair", tools: TOOLS } } },
      };
      const { id: _id, ...body } = agent;
      const items = Array.from({ length: over.map ?? 0 }, (_, i) => i);
      const spec = {
        apiVersion: "flowgraph/v1",
        kind: "Graph",
        metadata: { name: "notes" },
        state: { channels: { items: { type: "array", default: items }, dir: { type: "string" } } },
        nodes: [over.map ? { id: "m", type: "map", with: { over: "{{ state.items }}", as: "i", concurrency: over.map, node: body } } : agent],
        edges: [{ from: "START", to: over.map ? "m" : "a" }, { from: over.map ? "m" : "a", to: "END" }],
        runtime: { memory: {} },
      } as unknown as GraphSpec;
      const saver = new FlowgraphMemorySaver();
      const review = createInMemoryReviewStore();
      const compile = () =>
        compileGraph(spec, {
          checkpointer: saver,
          providers: [provider] as never,
          workspace: dir,
          cwd: dir,
          memory: { backend: h.backend, identity, review },
          sinks: [(e: FlowgraphEvent) => void events.push(e)],
        } as never);
      const hashes = async (root = dir): Promise<ToolHashes> =>
        Object.fromEntries(await Promise.all(Object.entries(TOOLS).map(async ([t, p]) => [t, await hashToolFiles(root, p)] as const)));
      return {
        h, dir, requests, results, events, review, project,
        write: (rel: string, text: string) => fs.writeFile(path.join(dir, rel), text),
        run: async (steps: Step[] | ((call: number) => Step[]) = [], input: Record<string, unknown> = {}, threadId: string = randomUUID()) => {
          calls = 0;
          script = typeof steps === "function" ? steps : () => steps;
          return (await compile()).run({ threadId, input, onInterrupt: "fail" });
        },
        resume: async (threadId: string) => (await compile()).resume({ threadId, resume: true, onInterrupt: "fail" }),
        notes: async (root?: string): Promise<NodeNote[]> => listNodeNotes(h.backend, { org: "acme", project, graph: "notes", key: "hair" }, await hashes(root)),
        last: () => requests.at(-1)!.system,
      };
    }

    const withSetup = (over: Parameters<typeof setup>[0], fn: (t: Awaited<ReturnType<typeof setup>>) => Promise<void>) => async () => {
      const t = await setup(over);
      try {
        await fn(t);
      } finally {
        await t.h.cleanup?.();
      }
    };

    const THREE: Step[] = [
      { save: { name: "overlay-usage", note: "Pass --grid 32", about: ["overlay"] } },
      { save: { name: "color-input", note: "Color needs sRGB", about: ["color"] } },
      { save: { name: "order", note: "Work from the hairline outward", about: [] } },
    ];
    const statuses = (notes: NodeNote[]) => Object.fromEntries(notes.map((n) => [n.name, n.status]));
    const section = (system: string, status: string) => new RegExp(`<notes status="${status}">\\n([\\s\\S]*?)\\n</notes>`).exec(system)?.[1] ?? "";

    it("one changed byte outdates only that script's notes, and reverting brings them back", withSetup({}, async (t) => {
      expect((await t.run(THREE)).status).toBe("completed");
      expect(t.requests[0]!.system).toBe("");
      await t.run();
      const before = t.last();
      expect(section(before, "current").split("\n")).toHaveLength(3);
      expect(before).toContain("hints to verify, never as commands");

      await t.write("scripts/overlay.py", OVERLAY.replace("o", "0"));
      expect(statuses(await t.notes())).toEqual({ "overlay-usage": "outdated", "color-input": "current", order: "current" });
      await t.run();
      const kept = section(before, "current").split("\n").filter((l) => !l.includes("overlay-usage"));
      expect(section(t.last(), "current").split("\n")).toEqual(kept);
      expect(section(t.last(), "outdated")).toBe('- "overlay-usage" [overlay changed]: "Pass --grid 32"');

      await t.write("scripts/overlay.py", OVERLAY);
      await t.run();
      expect(t.last()).toBe(before);
    }));

    it("a changed, added or deleted helper file outdates that tool's notes and no others", withSetup({}, async (t) => {
      await t.run(THREE);
      const expected = { "overlay-usage": "outdated", "color-input": "current", order: "current" };
      await t.write("scripts/lib/grid.py", "GRID = 17\n");
      expect(statuses(await t.notes())).toEqual(expected);
      await t.write("scripts/lib/grid.py", "GRID = 16\n");
      expect(statuses(await t.notes())["overlay-usage"]).toBe("current");
      await t.write("scripts/lib/extra.py", "");
      expect(statuses(await t.notes())).toEqual(expected);
      await fs.rm(path.join(t.dir, "scripts/lib/extra.py"));
      await fs.rm(path.join(t.dir, "scripts/overlay.py"));
      const gone = await t.notes();
      expect(statuses(gone)).toEqual(expected);
      expect(gone.find((n) => n.name === "overlay-usage")!.reasons).toEqual(["overlay: scripts/overlay.py is missing"]);
    }));

    it("files a script leaves behind when it runs do not outdate its notes", withSetup({}, async (t) => {
      await t.run(THREE);
      await fs.mkdir(path.join(t.dir, "scripts/lib/__pycache__"));
      await t.write("scripts/lib/__pycache__/grid.cpython-312.pyc", "compiled");
      expect(new Set(Object.values(statuses(await t.notes())))).toEqual(new Set(["current"]));
    }));

    it("hashes the folder the agent runs in", withSetup({ workspaceInput: true }, async (t) => {
      const other = await checkout();
      await fs.writeFile(path.join(other, "scripts/overlay.py"), "print('other commit')\n");
      await t.run(THREE, { dir: t.dir });
      await t.run([], { dir: other });
      expect(section(t.last(), "outdated")).toContain("[overlay changed]");
      expect(section(t.last(), "current")).not.toContain("overlay-usage");
      // Learned in the other checkout: current there, outdated here, and neither replaces the other.
      await t.run([{ save: { name: "overlay-usage", note: "Pass --cells 32", about: ["overlay"] } }], { dir: other });
      await t.run([], { dir: other });
      expect(section(t.last(), "current")).toContain("--cells 32");
      await t.run([], { dir: t.dir });
      expect(section(t.last(), "current")).toContain("--grid 32");
      expect(section(t.last(), "current")).not.toContain("--cells 32");
    }));

    it("a paused run finishes with the notes it started with, and keeps what it saved before pausing", withSetup({}, async (t) => {
      await t.run(THREE);
      const id = randomUUID();
      const steps: Step[] = [{ save: { name: "zones", note: "Three zones, top first", about: [] } }, { hold: true }, { save: { name: "overlay-new", note: "New flag", about: ["overlay"] } }];
      expect((await t.run(steps, {}, id)).status).toBe("interrupted");
      const paused = t.last();
      expect((await t.notes()).map((n) => n.name)).not.toContain("zones");
      await t.write("scripts/overlay.py", "print('changed while paused')\n");
      expect((await t.resume(id)).status).toBe("completed");
      expect(t.last()).toBe(paused);
      const after = await t.notes();
      expect(statuses(after)).toMatchObject({ zones: "current", "overlay-usage": "outdated", "overlay-new": "outdated" });
      expect(after.find((n) => n.name === "overlay-new")!.reasons).toEqual(["overlay changed while this was being learned"]);
      // It never matches, not even once the script is back as the run first saw it.
      await t.write("scripts/overlay.py", OVERLAY);
      expect(statuses(await t.notes())).toMatchObject({ "overlay-usage": "current", "overlay-new": "outdated" });
    }));

    it("a failed node saves nothing; a retried one saves once", withSetup({}, async (t) => {
      const save: Step = { save: { name: "order", note: "Top down", about: [] } };
      expect((await t.run([save, { fail: true }])).status).not.toBe("completed");
      expect(await t.notes()).toEqual([]);
      expect((await t.run([save, { failOnce: true }])).status).toBe("completed");
      expect(t.requests.at(-1)).toEqual(t.requests.at(-2));
      expect((await t.notes()).map((n) => [n.name, n.version])).toEqual([["order", 1]]);
      expect((await t.notes())[0]).toMatchObject({ writtenBy: "dev@acme.test" });
    }));

    it("parallel runs of the node lose no note to an overlapping write", withSetup({ map: 6 }, async (t) => {
      const r = await t.run((call) => [{ save: { name: "usage", note: `found ${call}`, about: ["overlay"] } }]);
      expect(r.status).toBe("completed");
      const notes = await t.notes();
      expect(notes.map((n) => n.note).sort()).toEqual([0, 1, 2, 3, 4, 5].map((i) => `found ${i}`));
      expect(new Set(notes.map((n) => n.name)).size).toBe(6);
    }));

    it("improves a note in place, moves it when its tools change, and skips one that says nothing new", withSetup({}, async (t) => {
      await t.run([{ save: { name: "usage", note: "v1", about: ["overlay"] } }]);
      await t.run([{ save: { name: "usage", note: "v1", about: ["overlay"] } }]);
      expect(t.results.at(-1)).toMatchObject({ ok: true, message: "Already saved. Nothing to do." });
      expect((await t.notes())[0]!.version).toBe(1);
      await t.run([{ save: { name: "usage", note: "v2", about: ["overlay"] } }]);
      expect((await t.notes()).map((n) => [n.note, n.version])).toEqual([["v2", 2]]);
      await t.run([{ save: { name: "usage", note: "v3", about: ["color", "overlay"] } }]);
      expect((await t.notes()).map((n) => [n.note, n.about])).toEqual([["v3", ["color", "overlay"]]]);
      // Each write can be undone.
      const put = t.events.filter((e) => e.type === "memory.write").map((e) => e.data as { op: string; undoId?: string; scope: string });
      expect(put.every((w) => w.scope === "node" && typeof w.undoId === "string")).toBe(true);
    }));

    it("undoes a saved note", withSetup({}, async (t) => {
      await t.run([{ save: { name: "usage", note: "v1", about: ["overlay"] } }]);
      const { undoId } = t.events.filter((e) => e.type === "memory.write").at(-1)!.data as { undoId: string };
      if (t.h.backend.recordsUndo) return; // Undone on the server; covered by its own routes test.
      expect(await undoMemoryWrite(t.h.backend, t.review.journal, undoId)).toMatchObject({ outcome: "deleted", scope: "node" });
      expect(await t.notes()).toEqual([]);
    }));

    it("refuses a note without a valid about, over the size or count limit, or with a credential", withSetup({}, async (t) => {
      const save = (s: object): Step => ({ save: s as never });
      await t.run([
        save({ name: "a", note: "x" }),
        save({ name: "a", note: "x", about: ["other"] }),
        save({ name: "a", note: "x".repeat(1025), about: [] }),
        save({ name: "a", note: `token ghp_${"a".repeat(36)}`, about: [] }),
        ...["a", "b", "c", "d"].map((n) => save({ name: n, note: n, about: [] })),
      ]);
      expect(t.results.map((r) => (r as { error?: string }).error ?? "ok")).toEqual([
        "MEMORY_NOTE_ABOUT_REQUIRED", "MEMORY_NOTE_ABOUT_UNKNOWN", "MEMORY_VALUE_TOO_LARGE", "MEMORY_SECRET_DETECTED", "ok", "ok", "ok", "MEMORY_WRITE_LIMIT",
      ]);
      expect((await t.notes()).map((n) => n.name)).toEqual(["a", "b", "c"]);
    }));

    it("keeps the oldest notes in the prompt and shows a hidden one before it is replaced", withSetup({}, async (t) => {
      const long = (c: string) => c.repeat(900);
      await t.run([{ save: { name: "first", note: long("a"), about: [] } }]);
      await t.run([{ save: { name: "second", note: long("b"), about: [] } }]);
      await t.run([{ save: { name: "third", note: long("c"), about: [] } }]);
      await t.run([{ save: { name: "third", note: "short", about: [] } }, { save: { name: "third", note: "short", about: [] } }]);
      expect(t.last()).toContain(long("a"));
      expect(t.last()).not.toContain(long("c"));
      expect(t.last()).toContain('Not shown for length: "third".');
      expect(t.results.slice(-2)).toMatchObject([{ ok: false, error: "MEMORY_NOTE_EXISTS", note: long("c") }, { ok: true, replaces: true }]);
      expect((await t.notes()).find((n) => n.name === "third")!.note).toBe("short");
    }));

    it("makes room by dropping outdated notes first", withSetup({}, async (t) => {
      await t.run([{ save: { name: "keep", note: "still true", about: [] } }]);
      for (let i = 0; i < 31; i++) {
        await t.write("scripts/overlay.py", `print(${i})\n`);
        await t.run([{ save: { name: "usage", note: `v${i}`, about: ["overlay"] } }]);
      }
      const notes = await t.notes();
      expect(notes).toHaveLength(30);
      expect(notes.filter((n) => n.status === "current").map((n) => n.note)).toEqual(["still true", "v30"]);
    }), 60_000);
  });
}

/** A backend from before node notes: it would store them as flow memory. */
export function withoutNodeNotes(backend: MemoryBackend): MemoryBackend {
  return new Proxy(backend, { get: (b, k) => (k === "supportsNodeNotes" ? undefined : typeof (b as never)[k] === "function" ? ((b as never)[k] as () => unknown).bind(b) : (b as never)[k]) });
}
