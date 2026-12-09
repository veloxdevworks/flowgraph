import * as path from "node:path";
import {
  fingerprintGraphSource,
  readGraphSourceRecord,
  writeGraphSourceRecord,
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
): Promise<void> {
  if (!hash) return;
  try {
    await writeGraphSourceRecord(runRecordRoot(workspace), threadId, {
      hash,
      graphPath: path.resolve(graphPath),
      recordedAt: new Date().toISOString(),
    });
  } catch {
    // ignore: the record only powers a resume warning
  }
}

export type GraphSourceCheck =
  | { status: "same" | "unknown" }
  | { status: "changed"; recordedAt: string; startedHash: string; currentHash: string };

/** Compare the thread's recorded graph with the graph about to resume it. */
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
  };
}

export function graphChangedMessage(threadId: string, check: Extract<GraphSourceCheck, { status: "changed" }>): string {
  return (
    `GRAPH_CHANGED_SINCE_START: the graph or a file it uses (subgraph, agent, script) changed since thread "${threadId}" ` +
    `was recorded (${check.recordedAt}). Resuming on the current graph; a node it no longer has cannot continue.`
  );
}
