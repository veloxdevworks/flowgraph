/**
 * Consolidation: merge many items under one prefix into a single summary item.
 *
 * The summary is written with attr `source: "consolidation"`. The originals are
 * not deleted: each is marked `consolidatedInto: <summary key>` and given a
 * grace TTL, so recall skips them at once and the sweep removes them after the
 * grace period. Until then `undoConsolidation` puts them back and removes the
 * summary. Pinned items are never consolidated. One run reads the 200 newest
 * items under the prefix; run it again to merge more.
 */
import { parseDuration } from "../runtime/duration.js";
import type { ScopedMemory } from "./handle.js";
import { MemoryError, MEMORY_PINNED_ATTR, type MemoryRecord, type MemoryScopeName } from "./types.js";

export const CONSOLIDATION_SOURCE = "consolidation";
/** Attr on an original pointing at the summary that replaced it. */
export const CONSOLIDATED_INTO_ATTR = "consolidatedInto";
/** Attr on an original holding its expiry before consolidation (null = none), restored by undo. */
export const CONSOLIDATED_EXPIRES_ATTR = "consolidatedExpiresAt";
/**
 * Attr on an original holding the summary version this consolidation wrote.
 * Undo removes the summary only while it is still at that version, so an edit
 * made after the merge is never deleted.
 */
export const CONSOLIDATED_SUMMARY_VERSION_ATTR = "consolidatedSummaryVersion";
export const CONSOLIDATION_DEFAULT_GRACE = "7d";
/** Items one consolidation reads (the search cap). Run it again to merge more. */
export const CONSOLIDATION_MAX_ITEMS = 200;

export interface ConsolidateOptions {
  scope: MemoryScopeName;
  /** Items whose key starts with this are merged. */
  prefix: string;
  /** Where the summary goes. May sit under `prefix`; it is never marked itself. */
  summaryKey: string;
  summary: unknown;
  /** Extra attrs for the summary. */
  attrs?: Record<string, unknown> | undefined;
  /** How long originals stay restorable ("7d" default). */
  grace?: string | number | undefined;
  /**
   * The items the summary was made from (as a `search` returned them). Only
   * these are marked, and only while still at the listed version; omit to
   * mark every eligible item under the prefix.
   */
  from?: ReadonlyArray<string | { key: string; version?: number | undefined }> | undefined;
  /** Org memory is read by every flow in the org: consolidating it needs this. */
  allowOrg?: boolean | undefined;
}

export interface ConsolidateResult {
  scope: MemoryScopeName;
  key: string;
  version: number;
  consolidated: string[];
  /** Keys left alone: changed since they were read, pinned, or with no room for the marker attrs. */
  skipped: string[];
  /** When the originals are swept (ms epoch). */
  removeAfter: number;
}

/** True for an item a summary has replaced (still in its grace period). */
export function isConsolidated(item: { attrs?: Record<string, unknown> | undefined }): boolean {
  return typeof item.attrs?.[CONSOLIDATED_INTO_ATTR] === "string";
}

function eligible(item: MemoryRecord, summaryKey: string): boolean {
  return item.key !== summaryKey && item.attrs?.[MEMORY_PINNED_ATTR] !== true && !isConsolidated(item);
}

function checkScope(scope: MemoryScopeName, allowOrg: boolean | undefined): void {
  if (scope === "run" || scope === "user" || scope === "subject") {
    throw new MemoryError("MEMORY_SCOPE_INVALID", `consolidation works on graph, agent, project or org memory, not ${scope}`);
  }
  if (scope === "org" && !allowOrg) {
    throw new MemoryError("MEMORY_SCOPE_FORBIDDEN", "consolidating org memory needs allowOrg: true (every flow in the org reads it)");
  }
}

/** Items under `prefix` a consolidation would merge, oldest first. */
export async function consolidationCandidates(
  memory: ScopedMemory,
  scope: MemoryScopeName,
  prefix: string,
  summaryKey: string,
  limit = 200,
): Promise<MemoryRecord[]> {
  const all = await memory.search({ scopes: [scope], prefix, limit: CONSOLIDATION_MAX_ITEMS });
  return all
    .filter((i) => eligible(i, summaryKey))
    .sort((a, b) => a.updatedAt - b.updatedAt || (a.key < b.key ? -1 : 1))
    .slice(0, limit);
}

export async function consolidateMemory(memory: ScopedMemory, opts: ConsolidateOptions): Promise<ConsolidateResult> {
  checkScope(opts.scope, opts.allowOrg);
  if (!opts.prefix) throw new MemoryError("MEMORY_KEY_INVALID", "consolidation needs a prefix");
  if (!opts.summaryKey) throw new MemoryError("MEMORY_KEY_INVALID", "consolidation needs a summary key");
  const graceMs = typeof opts.grace === "number" ? opts.grace : parseDuration(opts.grace ?? CONSOLIDATION_DEFAULT_GRACE);
  const current = await memory.search({ scopes: [opts.scope], prefix: opts.prefix, limit: CONSOLIDATION_MAX_ITEMS });
  const byKey = new Map(current.map((i) => [i.key, i]));

  let targets: Array<{ item: MemoryRecord; version?: number | undefined }>;
  const skipped: string[] = [];
  if (opts.from) {
    targets = [];
    for (const f of opts.from) {
      const key = typeof f === "string" ? f : f.key;
      const want = typeof f === "string" ? undefined : f.version;
      const item = byKey.get(key);
      if (!item || !eligible(item, opts.summaryKey) || (want !== undefined && item.version !== want)) {
        if (key !== opts.summaryKey) skipped.push(key);
        continue;
      }
      targets.push({ item, version: item.version });
    }
  } else {
    targets = current.filter((i) => eligible(i, opts.summaryKey)).map((item) => ({ item, version: item.version }));
  }

  const out = await memory.put(opts.scope, opts.summaryKey, opts.summary, {
    attrs: { ...(opts.attrs ?? {}), source: CONSOLIDATION_SOURCE, consolidatedFrom: targets.length },
  });

  const consolidated: string[] = [];
  for (const { item, version } of targets) {
    try {
      await memory.put(opts.scope, item.key, item.value, {
        attrs: {
          ...item.attrs,
          [CONSOLIDATED_INTO_ATTR]: opts.summaryKey,
          [CONSOLIDATED_EXPIRES_ATTR]: item.expiresAt ?? null,
          [CONSOLIDATED_SUMMARY_VERSION_ATTR]: out.version,
        },
        ttl: graceMs,
        ...(version !== undefined ? { ifVersion: version } : {}),
      });
      consolidated.push(item.key);
    } catch (err) {
      // Changed meanwhile, or no room for the marker attrs: leave it as it is.
      if (err instanceof MemoryError && (err.code === "MEMORY_VERSION_CONFLICT" || err.code === "MEMORY_ATTRS_INVALID")) {
        skipped.push(item.key);
        continue;
      }
      throw err;
    }
  }
  return { scope: opts.scope, key: opts.summaryKey, version: out.version, consolidated: consolidated.sort(), skipped, removeAfter: Date.now() + graceMs };
}

export interface UndoConsolidationResult {
  /** Originals put back (marker removed, earlier expiry restored). */
  restored: string[];
  /** The summary was removed (false when it had been edited since, or was already gone). */
  summaryRemoved: boolean;
}

/**
 * Reverse a consolidation while its originals are still in their grace period.
 * Originals already swept cannot come back. The summary is removed only while
 * it is still at the version the consolidation wrote (recorded on the
 * originals, or passed as `summaryVersion` from the consolidation result): a
 * summary edited or rewritten since stays.
 */
export async function undoConsolidation(
  memory: ScopedMemory,
  scope: MemoryScopeName,
  summaryKey: string,
  opts: { allowOrg?: boolean | undefined; summaryVersion?: number | undefined } = {},
): Promise<UndoConsolidationResult> {
  checkScope(scope, opts.allowOrg);
  const marked = await memory.search({ scopes: [scope], attrs: { [CONSOLIDATED_INTO_ATTR]: summaryKey }, limit: CONSOLIDATION_MAX_ITEMS });
  const restored: string[] = [];
  const now = Date.now();
  let writtenVersion = opts.summaryVersion;
  for (const item of marked) {
    const {
      [CONSOLIDATED_INTO_ATTR]: _into,
      [CONSOLIDATED_EXPIRES_ATTR]: prevExpiry,
      [CONSOLIDATED_SUMMARY_VERSION_ATTR]: summaryVersion,
      ...attrs
    } = item.attrs ?? {};
    if (writtenVersion === undefined && typeof summaryVersion === "number") writtenVersion = summaryVersion;
    const ttl = typeof prevExpiry === "number" ? Math.max(1, prevExpiry - now) : null;
    await memory.put(scope, item.key, item.value, { attrs, ttl, ifVersion: item.version });
    restored.push(item.key);
  }
  const summary = await memory.get(summaryKey, { scopes: [scope] });
  let summaryRemoved = false;
  // Without the version the consolidation wrote there is no safe guard: keep the summary.
  if (summary && summary.attrs?.["source"] === CONSOLIDATION_SOURCE && writtenVersion !== undefined && summary.version === writtenVersion) {
    try {
      await memory.delete(scope, summaryKey, { ifVersion: writtenVersion });
      summaryRemoved = true;
    } catch (err) {
      // Edited between the read and the delete: it stays.
      if (!(err instanceof MemoryError && err.code === "MEMORY_VERSION_CONFLICT")) throw err;
    }
  }
  return { restored: restored.sort(), summaryRemoved };
}
