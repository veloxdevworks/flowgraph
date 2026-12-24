/**
 * Agent-node wiring for node notes (`with.memory.node`): read and check them
 * before the run, the `save_note` tool, and saving when the node succeeds.
 */
import type { NodeRunContext } from "../context.js";
import type { NormalizedTools, ToolExecutor } from "../providers/tools.js";
import type { ToolSpec } from "../providers/types.js";
import { replayNodeKey, runScopeOf, toolArgsHash } from "../providers/replay-cache.js";
import { ISSUE_CODE } from "../runtime/run-issues.js";
import { sandboxesOf } from "../sandbox/profile.js";
import { containsSecret } from "../memory/engine.js";
import {
  assertNodeNotesSupported,
  checkNote,
  evictOutdatedNotes,
  listNodeNotes,
  NODE_NOTE_MAX_BYTES,
  NODE_NOTE_MAX_TOOLS,
  NODE_NOTES_PER_NODE,
  NODE_NOTES_PER_RUN,
  noteKey,
  renderNodeNotes,
  saveNodeNotes,
  type PendingNote,
  type SavedNoteWrite,
  type ToolHashes,
} from "../memory/node-notes.js";
import type { AgentMemoryConfig } from "../memory/recall.js";
import { MEMORY_RUNTIME, type MemoryRuntime } from "../memory/runtime.js";
import { nodeTuple } from "../memory/scope.js";
import { hashToolFiles } from "../memory/tool-hash.js";
import { MemoryError } from "../memory/types.js";
import type { RecallReplay } from "./agent-memory.js";

export const SAVE_NOTE_TOOL = "save_note";
/** Replay slots: what the first attempt read, and the notes waiting to be saved. */
export const NOTES_REPLAY_SLOT = "agent:notes";
export const PENDING_NOTES_REPLAY_SLOT = "agent:notes:pending";

/** What the node's first attempt read. A retry or resume keeps to it. */
interface NotesStart {
  tools: ToolHashes;
  notes: Array<{ key: string; name: string; version: number; about: string[]; pinned: boolean; shown: boolean }>;
  text: string;
}

export interface AgentNotes {
  /** Section for the system prompt, "" when there are no notes. */
  text: string;
  /** `save_note`, unless a sandbox profile makes the notes read-only. */
  tool: NormalizedTools | undefined;
  /** Store what the agent saved. Call once the node has succeeded; never throws. */
  commit(): Promise<void>;
}

/** Longest MCP tool name a note can depend on. */
const TOOL_NAME_MAX = 120;

/** Hash every declared tool in the folder the agent runs in, plus the definition of every MCP tool it has. */
async function hashTools(ctx: NodeRunContext, declared: Record<string, string[]>, specs: readonly ToolSpec[]): Promise<ToolHashes> {
  const out: ToolHashes = {};
  for (const [name, patterns] of Object.entries(declared)) out[name] = await hashToolFiles(ctx.workspace, patterns);
  for (const s of specs) {
    // `<server>:<tool>`; a declared tool's name has no colon, so the two can't clash.
    if (s.kind !== "mcp" || s.name.length > TOOL_NAME_MAX) continue;
    out[s.name] = { hash: toolArgsHash({ name: s.name, description: s.description ?? "", schema: s.schema ?? null }) };
  }
  return out;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The saved start, unless redaction changed what was stored (then memory is read again). */
function savedStart(value: unknown): NotesStart | undefined {
  if (!isObject(value) || !isObject(value["start"])) return undefined;
  return toolArgsHash(value["start"]) === value["digest"] ? (value["start"] as unknown as NotesStart) : undefined;
}

/** Which note access the node's sandbox profiles grant (every nested profile must). */
function access(ctx: NodeRunContext): { read: boolean; write: boolean; label?: string } {
  const stack = sandboxesOf(ctx);
  const write = stack.every((p) => p.memory?.write?.includes("node"));
  return { write, read: stack.every((p) => p.memory?.read?.includes("node") || p.memory?.write?.includes("node")), ...(stack.length > 0 ? { label: stack.at(-1)!.label } : {}) };
}

export async function agentNotes(
  ctx: NodeRunContext,
  config: AgentMemoryConfig | undefined,
  specs: readonly ToolSpec[],
  replay: (slot: string) => RecallReplay,
): Promise<AgentNotes | undefined> {
  const cfg = config?.node;
  if (!cfg) return undefined;
  const runtime = (ctx as unknown as Record<symbol, unknown>)[MEMORY_RUNTIME] as MemoryRuntime | undefined;
  if (!runtime?.exposeMemory) {
    throw new MemoryError("MEMORY_NOT_CONFIGURED", `agent node "${ctx.nodeId}" uses with.memory.node but the graph has no runtime.memory block (or no memory backend)`);
  }
  const allowed = access(ctx);
  if (!allowed.read) {
    throw new MemoryError("MEMORY_SCOPE_FORBIDDEN", `${allowed.label} does not allow agent node "${ctx.nodeId}" its own notes; add "node" to the profile's memory.write (or memory.read)`);
  }
  const backend = runtime.backend;
  await assertNodeNotesSupported(backend);

  const lg = (ctx as { _lgConfig?: { configurable?: Record<string, unknown> } })._lgConfig;
  const conf = lg?.configurable ?? {};
  const threadId = typeof conf["thread_id"] === "string" ? conf["thread_id"] : ctx.meta?.threadId;
  const binding = runtime.bindingFor(threadId);
  const node = { org: binding.org, project: binding.project, graph: binding.graph, key: cfg.key };
  const tuple = nodeTuple(node);
  const declared = cfg.tools ?? {};

  const notesFailed = (what: string, err: unknown): void => {
    ctx.issue({
      code: ISSUE_CODE.MEMORY_NODE_NOTES_FAILED,
      severity: "warning",
      message: `${what}: ${err instanceof Error ? err.message : String(err)}`,
      impact: "The step still ran, but did not use or keep everything it learned.",
      remediation: "Check the memory backend.",
    });
  };

  const startSlot = replay(NOTES_REPLAY_SLOT);
  let start = savedStart(startSlot.get());
  if (!start) {
    const tools = await hashTools(ctx, declared, specs);
    for (const [tool, h] of Object.entries(tools)) {
      if (!("problem" in h)) continue;
      ctx.issue({
        code: ISSUE_CODE.MEMORY_NODE_TOOL_UNREADABLE,
        severity: "warning",
        message: `with.memory.node.tools.${tool}: ${h.problem}`,
        impact: `Notes about ${tool} are treated as outdated, and no new ones are saved.`,
        remediation: "Fix the path; it is relative to the folder the agent runs in.",
        detail: { tool },
      });
    }
    let notes: Awaited<ReturnType<typeof listNodeNotes>> = [];
    try {
      notes = await listNodeNotes(backend, node, tools);
    } catch (err) {
      notesFailed("notes from earlier runs could not be read", err);
    }
    const rendered = renderNodeNotes(notes);
    const shown = new Set(rendered.shown);
    start = {
      tools,
      text: rendered.text,
      notes: notes
        .filter((n) => n.status === "current")
        .map(({ key, name, version, about, pinned }) => ({ key, name, version, about, pinned, shown: shown.has(key) })),
    };
    startSlot.set({ digest: toolArgsHash(start), start });
    ctx.emit("memory.notes", {
      nodeId: ctx.nodeId,
      key: cfg.key,
      current: start.notes.length,
      shown: rendered.shown.length,
      outdated: notes.filter((n) => n.status === "outdated").map((n) => ({ name: n.name, reasons: n.reasons })),
      estTokens: rendered.estTokens,
    });
  }
  const begun = start;

  const pendingSlot = replay(PENDING_NOTES_REPLAY_SLOT);
  const pending = (): PendingNote[] => {
    const v = pendingSlot.get();
    return Array.isArray(v) ? (v as PendingNote[]) : [];
  };

  const commit = async (): Promise<void> => {
    const waiting = pending();
    if (waiting.length === 0) return;
    const journal = runtime.review?.journal;
    const onWrite = async (w: SavedNoteWrite): Promise<void> => {
      let undoId = w.undoId;
      if (!undoId && journal && !w.deduped && w.previous !== undefined) {
        undoId = await journal
          .record({ tuple, scope: "node", key: w.key, version: w.version, previous: w.previous, createdAt: Date.now(), runId: ctx.meta?.runId, nodeId: ctx.nodeId })
          // The note is stored; it just can't be undone from the notice.
          .catch(() => undefined);
      }
      ctx.emit("memory.write", { nodeId: ctx.nodeId, tool: SAVE_NOTE_TOOL, op: w.op, scope: "node", key: w.key, version: w.version, deduped: w.deduped, ...(undoId ? { undoId } : {}) });
    };
    const capturePrevious = !!journal || !!backend.recordsUndo;
    try {
      const after = { ...begun.tools };
      for (const [name, patterns] of Object.entries(declared)) {
        if (waiting.some((p) => p.about.includes(name))) after[name] = await hashToolFiles(ctx.workspace, patterns);
      }
      const stored = await backend.list(tuple, { limit: NODE_NOTES_PER_NODE * 4 });
      const incoming = waiting.filter((p) => !begun.notes.some((n) => n.name === p.name)).length;
      await evictOutdatedNotes(backend, tuple, stored.map((r) => checkNote(r, after)), incoming, capturePrevious, onWrite);
      const taskId = conf["__pregel_task_id"];
      await saveNodeNotes({
        backend,
        tuple,
        pending: waiting,
        before: begun.tools,
        after,
        known: begun.notes,
        executionId:
          threadId && typeof taskId === "string"
            ? JSON.stringify([threadId, conf["checkpoint_ns"] ?? "", taskId, replayNodeKey(runScopeOf(lg)?.path ?? [], ctx.nodeId)])
            : undefined,
        writtenBy: binding.user || undefined,
        runId: ctx.meta?.runId,
        capturePrevious,
        onWrite,
      });
    } catch (err) {
      notesFailed("notes from this run could not be saved", err);
    }
  };

  return { text: begun.text, tool: allowed.write ? saveNoteTool(begun, pending, (v) => pendingSlot.set(v), readNote) : undefined, commit };

  async function readNote(key: string): Promise<string | undefined> {
    const row = await backend.get(tuple, key);
    return row ? checkNote(row, begun.tools).note : undefined;
  }
}

/** `name` as a storage name: letters, digits, dots, dashes and underscores. */
const cleanName = (name: string): string => name.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 64);

function saveNoteTool(
  start: NotesStart,
  pending: () => PendingNote[],
  setPending: (notes: PendingNote[]) => void,
  readNote: (key: string) => Promise<string | undefined>,
): NormalizedTools {
  const tools = Object.keys(start.tools);
  /** Names whose unseen text this attempt has been given. */
  const seen = new Set<string>();
  const refuse = (error: string, message: string, extra: Record<string, unknown> = {}) => ({ ok: false, error, message, ...extra });

  const exec: ToolExecutor = async (args) => {
    const rec = isObject(args) ? args : {};
    const name = typeof rec["name"] === "string" ? cleanName(rec["name"]) : "";
    if (!name) return refuse("MEMORY_KEY_INVALID", "name is required, e.g. overlay-usage");
    const note = typeof rec["note"] === "string" ? rec["note"].trim() : "";
    if (!note) return refuse("MEMORY_VALUE_REQUIRED", "note is required");
    const size = Buffer.byteLength(note);
    if (size > NODE_NOTE_MAX_BYTES) return refuse("MEMORY_VALUE_TOO_LARGE", `the note is ${size} bytes; keep it under ${NODE_NOTE_MAX_BYTES}`);
    if (!Array.isArray(rec["about"])) {
      return refuse("MEMORY_NOTE_ABOUT_REQUIRED", tools.length > 0 ? `about is required: the tools this note depends on (${tools.join(", ")}), or [] if none` : "about is required: pass []");
    }
    const about = [...new Set(rec["about"])] as string[];
    const unknown = about.filter((t) => !tools.includes(t));
    if (unknown.length > 0) return refuse("MEMORY_NOTE_ABOUT_UNKNOWN", `about may only name ${tools.length > 0 ? tools.join(", ") : "nothing: this step declares no tools"} (got ${JSON.stringify(unknown)})`);
    if (about.length > NODE_NOTE_MAX_TOOLS) return refuse("MEMORY_NOTE_ABOUT_TOO_MANY", `a note may be about at most ${NODE_NOTE_MAX_TOOLS} tools`);
    const deps: Record<string, string> = {};
    for (const t of about.sort()) {
      const h = start.tools[t]!;
      if ("problem" in h) return refuse("MEMORY_NOTE_TOOL_UNREADABLE", `${t} can't be tracked (${h.problem}), so a note about it can't be kept`);
      deps[t] = h.hash;
    }
    if (containsSecret(`${name}\n${note}`)) return refuse("MEMORY_SECRET_DETECTED", "the note looks like it contains a credential");

    const waiting = pending();
    const existing = start.notes.filter((n) => n.name === name);
    const again = waiting.some((p) => p.name === name);
    if (!again) {
      for (const n of existing) {
        const text = await readNote(n.key);
        if (text === undefined) continue;
        if (text === note && n.key === noteKey(name, deps)) return { ok: true, name, message: "Already saved. Nothing to do." };
        // It would replace a note the agent has not read.
        if (!n.shown && !seen.has(n.key)) {
          seen.add(n.key);
          return refuse("MEMORY_NOTE_EXISTS", "a note with this name exists and was not shown to you; save again to replace it with a version that includes what it says", { note: text });
        }
      }
      if (waiting.length >= NODE_NOTES_PER_RUN) return refuse("MEMORY_WRITE_LIMIT", `at most ${NODE_NOTES_PER_RUN} notes per run; improve one you already saved instead`);
      if (existing.length === 0 && start.notes.length >= NODE_NOTES_PER_NODE) {
        return refuse("MEMORY_SCOPE_FULL", `this step already has ${NODE_NOTES_PER_NODE} notes; improve one of them instead`);
      }
    }
    setPending([...waiting.filter((p) => p.name !== name), { name, note, about }]);
    return { ok: true, name, ...(existing.length > 0 ? { replaces: true } : {}), message: "Kept when this step succeeds." };
  };

  return {
    specs: [
      {
        name: SAVE_NOTE_TOOL,
        kind: "function",
        ref: SAVE_NOTE_TOOL,
        description:
          "Save what you learned about how to do this job, so the next run of this step can go straight to it: " +
          "which command and flags work, in what order, what to avoid. Save the method, never this run's answer or data. " +
          "If a note from an earlier run covers it, save under that note's name with the improved full text instead of adding another. " +
          "If you learned nothing new, don't save. " +
          `At most ${NODE_NOTES_PER_RUN} notes per run, ${NODE_NOTE_MAX_BYTES} bytes each. No secrets or personal data.`,
        schema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Short stable name, e.g. overlay-usage. An existing name replaces that note." },
            note: { type: "string", description: "The note, complete on its own" },
            about: {
              type: "array",
              items: { type: "string", ...(tools.length > 0 ? { enum: tools } : {}) },
              maxItems: tools.length > 0 ? NODE_NOTE_MAX_TOOLS : 0,
              description:
                "Every tool this note would be wrong without: if the tool changes, the note must be checked again. [] only when it holds whatever the tools do.",
            },
          },
          required: ["name", "note", "about"],
        },
      },
    ],
    executors: new Map([[SAVE_NOTE_TOOL, exec]]),
  };
}
