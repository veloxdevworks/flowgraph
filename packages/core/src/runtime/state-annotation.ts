/**
 * Build a LangGraph state Annotation from the graph spec's channels.
 * Adds a reserved `__once` channel for idempotency bookkeeping.
 */

import { RemoveMessage } from "@langchain/core/messages";
import { Annotation, messagesStateReducer } from "@langchain/langgraph";
import { compileChannelContract, ContractSchemaError, type ChannelContractCheck, type GraphSpec } from "@flowgraph/spec";
import { registry, type NodeRegistry } from "../registry.js";
import { ISSUES_CHANNEL_CAP, issueDedupeKey, type RunIssue } from "./run-issues.js";
import { MAP_MEMO_CHANNEL, reduceMapMemo } from "./map-memo.js";
import { reduceRouting, ROUTING_CHANNEL } from "./routing-policy.js";
import { RUN_MEMORY_CHANNEL, reduceRunMemory } from "../memory/run-memory.js";

export const ONCE_CHANNEL = "__once";
/** Declared so checkpoints written by older versions still load; the engine no longer reads or writes it. */
export const REPLAY_CHANNEL = "__agentReplay";
/** Persist the output directory selected for a historical branch. */
export const REPLAY_WORKSPACE_CHANNEL = "__replayWorkspace";
/** Original execution root, pinned before the first node runs. */
export const WORKSPACE_CHANNEL = "__workspace";
/** Workspace declarations whose changes could hide pending side-effect journals. */
export const WORKSPACE_NODES_CHANNEL = "__workspaceNodes";
/** Fan-in bags keyed by map id and dispatch round; legacy arrays remain readable. */
export const MAP_COLLECT_CHANNEL = "__mapCollect";
/** Per-Send map worker payload (index, item, binding name). */
export const MAP_TASK_CHANNEL = "__mapTask";
/** Persisted `service` start intents for rehydrate-on-resume. */
export const SERVICES_CHANNEL = "__services";
/** Paths of git worktrees created by `type: worktree` (cleanupOnEnd). */
export const WORKTREES_CHANNEL = "__worktrees";
/**
 * Worktree paths a subgraph may use but did not create: the parent thread's, handed down only by
 * a `subgraph` node with `inheritWorktrees: true`. Read-only for the child (see {@link usableWorktreePaths}).
 */
export const INHERITED_WORKTREES_CHANNEL = "__inheritedWorktrees";
/** Accumulated run issues (capped; full history is on disk). */
export const ISSUES_CHANNEL = "__issues";
/** Append-only record of every accepted gate answer (who, when, what), kept across loops. */
export const GATE_HISTORY_CHANNEL = "__gateHistory";
export const GATE_HISTORY_CAP = 500;

export const RESERVED_STATE_CHANNELS = [
  ROUTING_CHANNEL,
  ONCE_CHANNEL,
  REPLAY_CHANNEL,
  REPLAY_WORKSPACE_CHANNEL,
  WORKSPACE_CHANNEL,
  WORKSPACE_NODES_CHANNEL,
  MAP_COLLECT_CHANNEL,
  MAP_TASK_CHANNEL,
  MAP_MEMO_CHANNEL,
  SERVICES_CHANNEL,
  WORKTREES_CHANNEL,
  INHERITED_WORKTREES_CHANNEL,
  ISSUES_CHANNEL,
  GATE_HISTORY_CHANNEL,
  RUN_MEMORY_CHANNEL,
] as const;

export { RUN_MEMORY_CHANNEL };

type ChannelDef = NonNullable<GraphSpec["state"]>["channels"][string];

export type ChannelReducerAndDefault = {
  reducer: (current: unknown, incoming: unknown) => unknown;
  default: () => unknown;
};

/** Optional sink for a removal the messages reducer ignores. */
export type ReducerWarn = (message: string, data?: Record<string, unknown>) => void;

/** A write that leaves a channel holding a value its `type` or `schema` rejects. */
export class ChannelWriteError extends Error {
  readonly code = "CHANNEL_WRITE_INVALID";
  readonly retryable = false;
  constructor(
    readonly channel: string,
    readonly problems: string,
    contract: "schema" | "type",
    value?: unknown,
  ) {
    const got = problems.startsWith("/ must be ") ? ` (got ${describeValue(value)})` : "";
    super(`Channel "${channel}" rejected a write: the value does not match its ${contract}: ${problems}${got}`);
    this.name = "ChannelWriteError";
  }
}

function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/**
 * Resolve reducer/default for a channel — exported for unit tests. The reducer also checks the
 * value the channel would hold after the write against its `type` / `schema` (`null` is every
 * channel's empty value and always passes), and throws
 * {@link ChannelWriteError} (code `CHANNEL_WRITE_INVALID`) when it does not conform.
 */
export function channelReducerAndDefault(
  channelName: string,
  ch: ChannelDef,
  warn?: ReducerWarn,
  reg: NodeRegistry = registry,
): ChannelReducerAndDefault {
  const base = baseReducerAndDefault(channelName, ch, warn, reg);
  const check = channelContractCheck(channelName, ch);
  if (!check) return base;
  const contract = ch.schema ? "schema" : "type";
  return {
    default: base.default,
    reducer: (current, incoming) => {
      const next = base.reducer(current, incoming);
      if (next === undefined || next === null) return next;
      const problems = check(next);
      if (problems) throw new ChannelWriteError(channelName, problems, contract, next);
      return next;
    },
  };
}

function channelContractCheck(channelName: string, ch: ChannelDef): ChannelContractCheck | undefined {
  if (ch.reducer === "messages" || (ch.type === "messages" && !ch.schema)) return undefined;
  try {
    return compileChannelContract({ type: ch.type, schema: ch.schema });
  } catch (cause) {
    if (cause instanceof ContractSchemaError) {
      throw new ContractSchemaError(`Channel "${channelName}": invalid schema: ${cause.message}`, { cause });
    }
    throw cause;
  }
}

function baseReducerAndDefault(
  channelName: string,
  ch: ChannelDef,
  warn?: ReducerWarn,
  reg: NodeRegistry = registry,
): ChannelReducerAndDefault {
  if (ch.reducer === "append") {
    return {
      reducer: (cur: unknown, inc: unknown) => {
        const current = (cur as unknown[] | undefined) ?? [];
        const incoming = Array.isArray(inc) ? inc : [inc];
        return [...current, ...incoming];
      },
      default: () => (ch.default as unknown[] | undefined) ?? [],
    };
  }

  if (ch.reducer === "merge" || ch.reducer === "mergeDeep") {
    return {
      reducer: (cur: unknown, inc: unknown) => {
        const current = (cur as Record<string, unknown> | undefined) ?? {};
        const incoming = inc as Record<string, unknown>;
        return ch.reducer === "mergeDeep"
          ? deepMerge(current, incoming)
          : { ...current, ...incoming };
      },
      default: () => (ch.default as Record<string, unknown> | undefined) ?? {},
    };
  }

  if (ch.type === "messages" || ch.reducer === "messages") {
    return {
      reducer: makeSafeMessagesReducer(channelName, warn),
      default: () => (ch.default as unknown[] | undefined) ?? [],
    };
  }

  if (typeof ch.reducer === "string" && ch.reducer.startsWith("custom:")) {
    const reducerName = ch.reducer.slice("custom:".length);
    const fn = reg.getReducer(reducerName);
    if (!fn) {
      throw new Error(
        `Channel "${channelName}" uses reducer "custom:${reducerName}" but no reducer is registered under that name. ` +
          `Call registry.registerReducer("${reducerName}", fn) or add imports: [{ reducers: "..." }] before compiling this graph.`,
      );
    }
    return {
      reducer: (cur, inc) => {
        try {
          return fn(cur, inc);
        } catch (cause) {
          throw Object.assign(
            new Error(`Channel "${channelName}" reducer "${reducerName}": ${cause instanceof Error ? cause.message : String(cause)}`, { cause }),
            { code: "REDUCER_FAILED", channel: channelName, reducer: reducerName },
          );
        }
      },
      default: () => ch.default ?? null,
    };
  }

  return {
    reducer: (_cur: unknown, inc: unknown) => inc,
    default: () => ch.default ?? null,
  };
}

export function buildStateAnnotation(
  spec: GraphSpec,
  warn?: ReducerWarn,
  reg: NodeRegistry = registry,
): ReturnType<typeof Annotation.Root> {
  const channels = spec.state?.channels ?? {};
  const fields: Record<string, unknown> = {};

  for (const [name, ch] of Object.entries(channels)) {
    if (!ch || typeof ch !== "object") continue;
    const { reducer, default: defaultFn } = channelReducerAndDefault(name, ch, warn, reg);
    fields[name] = Annotation<unknown>({
      reducer,
      default: defaultFn,
    });
  }

  if (Object.keys(fields).length === 0) {
    fields["result"] = Annotation<unknown>({
      reducer: (_cur: unknown, inc: unknown) => inc,
      default: () => null,
    });
  }

  const mergeRecords = {
    reducer: (cur: Record<string, unknown> = {}, inc: Record<string, unknown>) => ({ ...cur, ...inc }),
    default: () => ({}),
  };

  // Reserved idempotency channel: merge of completed once-keys → results
  fields[ONCE_CHANNEL] = Annotation<Record<string, unknown>>(mergeRecords);
  // Unused, kept on purpose: threads checkpointed by earlier releases carry
  // values (and pending writes) for this channel, and keeping it declared
  // means those checkpoints restore into the same channel set. Nothing reads
  // or writes it; agent replay entries come from the snapshot the engine
  // attaches to interrupts (providers/replay-cache.ts).
  fields[REPLAY_CHANNEL] = Annotation<Record<string, unknown>>({
    reducer: (cur: Record<string, unknown> = {}, inc: Record<string, unknown>) => {
      const out: Record<string, unknown> = { ...cur };
      for (const [k, v] of Object.entries(inc ?? {})) {
        if (v == null) delete out[k];
        else out[k] = v;
      }
      return out;
    },
    default: () => ({}),
  });
  fields[SERVICES_CHANNEL] = Annotation<Record<string, unknown>>({
    reducer: (cur: Record<string, unknown> = {}, inc: Record<string, unknown>) => {
      const out: Record<string, unknown> = { ...cur };
      for (const [k, v] of Object.entries(inc ?? {})) {
        if (v == null) delete out[k];
        else out[k] = v;
      }
      return out;
    },
    default: () => ({}),
  });
  fields[REPLAY_WORKSPACE_CHANNEL] = Annotation<string | null>({ reducer: (_cur, incoming) => incoming, default: () => null });
  fields[WORKSPACE_CHANNEL] = Annotation<string | null>({ reducer: (_cur, incoming) => incoming, default: () => null });
  fields[WORKSPACE_NODES_CHANNEL] = Annotation<Record<string, string> | null>({ reducer: (_cur, incoming) => incoming, default: () => null });
  fields[MAP_TASK_CHANNEL] = Annotation<unknown>({
    reducer: (_cur: unknown, inc: unknown) => inc,
    default: () => null,
  });
  fields[WORKTREES_CHANNEL] = Annotation<unknown[]>({
    reducer: (cur: unknown[] = [], inc: unknown) => {
      const incoming = Array.isArray(inc) ? inc : [inc];
      return [...cur, ...incoming];
    },
    default: () => [],
  });
  fields[INHERITED_WORKTREES_CHANNEL] = Annotation<unknown[]>({
    reducer: (_cur: unknown[] = [], inc: unknown) => (Array.isArray(inc) ? inc : []),
    default: () => [],
  });
  fields[ISSUES_CHANNEL] = Annotation<RunIssue[]>({
    reducer: (cur: RunIssue[] = [], inc: unknown) => {
      const incoming = (Array.isArray(inc) ? inc : [inc]) as RunIssue[];
      const out = [...cur];
      const seen = new Set(cur.map((i) => issueDedupeKey(i)));
      for (const issue of incoming) {
        if (!issue || typeof issue !== "object" || typeof issue.code !== "string") continue;
        const key = issueDedupeKey(issue);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(issue);
      }
      return out.length > ISSUES_CHANNEL_CAP ? out.slice(-ISSUES_CHANNEL_CAP) : out;
    },
    default: () => [],
  });
  fields[GATE_HISTORY_CHANNEL] = Annotation<unknown[]>({
    reducer: (cur: unknown[] = [], inc: unknown) => {
      const out = [...cur, ...(Array.isArray(inc) ? inc : [inc])];
      return out.length > GATE_HISTORY_CAP ? out.slice(-GATE_HISTORY_CAP) : out;
    },
    default: () => [],
  });
  fields[ROUTING_CHANNEL] = Annotation<Record<string, unknown>>({
    reducer: reduceRouting,
    default: () => ({}),
  });
  fields[MAP_MEMO_CHANNEL] = Annotation({ reducer: reduceMapMemo, default: () => ({}) });
  // Run memory (`scope: run`): a list of write ops per update, replayed in order.
  fields[RUN_MEMORY_CHANNEL] = Annotation({ reducer: reduceRunMemory, default: () => ({}) });
  fields[MAP_COLLECT_CHANNEL] = Annotation<Record<string, unknown>>({
    reducer: reduceMapCollect,
    default: () => ({}),
  });

  return Annotation.Root(fields as Parameters<typeof Annotation.Root>[0]);
}

export function reduceMapCollect(cur: Record<string, unknown> = {}, inc: Record<string, unknown>): Record<string, unknown> {
  const out = { ...cur };
  for (const [id, value] of Object.entries(inc ?? {})) {
    if (Array.isArray(value)) {
      // Resume pending tasks saved by an older build without discarding their results.
      out[id] = [...(Array.isArray(out[id]) ? out[id] as unknown[] : []), ...value];
      continue;
    }
    if (!value || typeof value !== "object") continue;
    // `plan` / `sent` / `wave` are a dependsOn map's bookkeeping; a later write replaces each.
    const { reset, ...next } = value as { round?: string; items?: Array<{ i: number; v: unknown }>; reset?: boolean };
    if (typeof next.round !== "string" || !Array.isArray(next.items)) continue;
    if (reset) { out[id] = next; continue; }
    const prior = out[id] as { round?: string; items?: Array<{ i: number; v: unknown }> } | undefined;
    if (prior?.round !== next.round) continue;
    const items = new Map((prior.items ?? []).map((item) => [item.i, item]));
    for (const item of next.items) items.set(item.i, item);
    out[id] = { ...prior, ...next, items: [...items.values()] };
  }
  return out;
}

/**
 * LangGraph's messages reducer throws when a removal names an id that is not
 * in the channel. That removal is ignored instead. An id added earlier in the
 * same write still counts, so `[m3, Remove(m3)]` removes `m3`.
 */
function makeSafeMessagesReducer(channelName: string, warn?: ReducerWarn) {
  return (current: unknown, incoming: unknown): unknown => {
    const currentList = Array.isArray(current) ? current : current == null ? [] : [current];
    const present = new Set(currentList.map(messageIdOf).filter((id): id is string => id != null));
    const incomingList = Array.isArray(incoming) ? incoming : [incoming];
    const filtered: unknown[] = [];
    for (const message of incomingList) {
      const id = messageIdOf(message);
      if (!isRemoval(message)) {
        filtered.push(message);
        if (id) present.add(id);
        continue;
      }
      if (id == null || id === "__remove_all__" || present.has(id)) {
        filtered.push(message);
        if (id && id !== "__remove_all__") present.delete(id);
        continue;
      }
      warn?.(`messages channel "${channelName}": RemoveMessage for unknown id "${id}" ignored`, {
        channel: channelName,
        id,
      });
    }
    if (filtered.length === 0) return currentList;
    return messagesStateReducer(currentList as never, filtered as never);
  };
}

function messageIdOf(message: unknown): string | undefined {
  if (message == null || typeof message !== "object") return undefined;
  const id = (message as { id?: unknown }).id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function isRemoval(message: unknown): boolean {
  if (RemoveMessage.isInstance(message)) return true;
  return message != null && typeof message === "object" && (message as { type?: unknown }).type === "remove";
}

function deepMerge(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b)) {
    const existing = out[k];
    if (
      existing != null &&
      typeof existing === "object" &&
      !Array.isArray(existing) &&
      v != null &&
      typeof v === "object" &&
      !Array.isArray(v)
    ) {
      out[k] = deepMerge(existing as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function worktreePaths(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.flatMap((w) => (typeof (w as { path?: unknown } | null)?.path === "string" ? [(w as { path: string }).path] : []))
    : [];
}

/** Paths of the worktrees this thread's own `worktree` nodes created (the ones it may remove). */
export function ownWorktreePaths(state: Record<string, unknown>): string[] {
  return worktreePaths(state[WORKTREES_CHANNEL]);
}

/** Paths a subgraph was handed by its parent with `inheritWorktrees: true`: usable, never removable. */
export function inheritedWorktreePaths(state: Record<string, unknown>): string[] {
  return worktreePaths(state[INHERITED_WORKTREES_CHANNEL]);
}

/** Worktrees a node may use as a working directory: this thread's own, then any inherited from a parent. */
export function usableWorktreePaths(state: Record<string, unknown>): string[] {
  return [...ownWorktreePaths(state), ...inheritedWorktreePaths(state)];
}
