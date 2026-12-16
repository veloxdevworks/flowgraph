import * as path from "node:path";
import {
  FlowError,
  fingerprintGraphSource,
  resolveGraphRef,
  readGraphSourceRecord,
  writeGraphSourceRecord,
  GRAPH_SOURCE_SEGMENT_CAP,
  type GraphSourceSegment,
} from "@flowgraph/core";
import type { GraphSpec } from "@flowgraph/spec";

/** Where the CLI keeps per-thread records: beside the engine's run issues. */
export function runRecordRoot(workspace: string): string {
  return path.join(workspace, ".flowgraph");
}

/** Fingerprint for a run about to start; never fails the run. */
export async function graphSourceHash(spec: GraphSpec, graphDir: string): Promise<string | undefined> {
  try {
    return (await fingerprintGraphSource(spec, { graphDir })).hash;
  } catch {
    return undefined;
  }
}

/** Record which graph a thread started on. Best effort: a failed write never fails the run. */
export async function recordGraphSource(
  workspace: string,
  threadId: string,
  graphPath: string,
  hash: string | undefined,
  command: "run" | "resume" = "run",
): Promise<void> {
  if (!hash) return;
  try {
    const root = runRecordRoot(workspace);
    const previous = command === "resume" ? await readGraphSourceRecord(root, threadId) : undefined;
    const now = new Date().toISOString();
    const last = previous?.segments?.at(-1)?.hash ?? previous?.hash;
    const segment: GraphSourceSegment = { command, hash, at: now, ...(last !== undefined && last !== hash ? { changedFrom: last } : {}) };
    const segments = [...(previous?.segments ?? (previous ? [{ command: "run" as const, hash: previous.hash, at: previous.recordedAt }] : [])), segment].slice(-GRAPH_SOURCE_SEGMENT_CAP);
    await writeGraphSourceRecord(root, threadId, {
      hash,
      graphPath: path.resolve(graphPath),
      recordedAt: now,
      segments,
    });
  } catch {
    // ignore: the record only powers a resume warning
  }
}

export type GraphSourceCheck =
  | { status: "same" | "unknown" }
  | { status: "changed"; recordedAt: string; startedHash: string; currentHash: string; originalHash?: string };

/**
 * Compare the graph about to resume the thread with the one it last ran on. Every resume re-records
 * its graph (`recordGraphSource`), so this compares against the previous segment, not the original start:
 * each change is reported once, by the resume that first runs on it, and later resumes on the same graph
 * stay quiet. `originalHash` names the first segment's graph for context.
 */
export async function checkGraphSource(
  workspace: string,
  threadId: string,
  currentHash: string | undefined,
): Promise<GraphSourceCheck> {
  const record = await readGraphSourceRecord(runRecordRoot(workspace), threadId);
  if (!record || !currentHash) return { status: "unknown" };
  if (record.hash === currentHash) return { status: "same" };
  return {
    status: "changed",
    recordedAt: record.recordedAt,
    startedHash: record.hash,
    currentHash,
    ...(record.segments?.[0]?.hash ? { originalHash: record.segments[0].hash } : {}),
  };
}

export function graphChangedMessage(threadId: string, check: Extract<GraphSourceCheck, { status: "changed" }>): string {
  return (
    `GRAPH_CHANGED_SINCE_START: the graph or a file it uses (subgraph, agent, script) changed since thread "${threadId}" ` +
    `was recorded (${check.recordedAt}). Resuming on the current graph; a node it no longer has cannot continue.`
  );
}

/**
 * A graph argument may name a versioned flow: its folder or `flow.yaml`, with an optional
 * `@<version>`, `@current` or `@draft/<name>`. Plain graph files pass through.
 */
export async function resolveCliGraphRef(ref: string, cwd: string): Promise<string> {
  try {
    return await resolveGraphRef(ref, { cwd });
  } catch (err) {
    if (err instanceof FlowError) throw Object.assign(new Error(err.message), { code: err.code, exitCode: 2 });
    throw err;
  }
}
