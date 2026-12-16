/**
 * Graph source fingerprints.
 *
 * A run's behaviour depends on the graph file and on the local files it pulls
 * in: subgraph files, AGENT.md definitions and script sources. A fingerprint
 * bundles those into one self-contained spec (the same inlining remote runs use)
 * and hashes it, so a host can tell whether a paused thread's graph changed
 * before it resumes it, and can keep the bundled spec to resume on the graph
 * the run started with.
 *
 * Hosts store the fingerprint beside their own run records; the checkpoint
 * format does not change.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import type { GraphSpec } from "@flowgraph/spec";
import { bundleGraphForRemote } from "./bundle-graph.js";

export interface GraphSourceFingerprint {
  /** `sha256:<hex>` of the bundled spec in canonical JSON (sorted keys). */
  hash: string;
  /** The graph with local subgraphs, agents and script files inlined. */
  bundled: GraphSpec;
  /**
   * References the fingerprint could not inline (skills, plugin modules, files
   * that failed to load). Changes to those are not detected.
   */
  notCaptured: string[];
}

/** JSON with object keys sorted at every level; `undefined` members are dropped. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && typeof v !== "function")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** `sha256:<hex>` of a spec in canonical JSON. */
export function hashGraphSpec(spec: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(spec)).digest("hex")}`;
}

/** Remote-only limits are not about the graph's content, so they are not reported. */
const HOST_ONLY_BLOCKER =
  /\(type shell\)|transport stdio|cannot run remotely — custom (node|provider|reducer) modules/;

/**
 * Fingerprint a loaded graph and the local files it references.
 *
 * `graphDir` is the directory relative references resolve from (the graph
 * file's directory). The input spec is not modified.
 */
export async function fingerprintGraphSource(
  spec: GraphSpec,
  opts: { graphDir: string },
): Promise<GraphSourceFingerprint> {
  const bundled = await bundleGraphForRemote(spec, { cwd: opts.graphDir });
  return {
    hash: hashGraphSpec(bundled.spec),
    bundled: bundled.spec,
    notCaptured: bundled.blockers.filter((b) => !HOST_ONLY_BLOCKER.test(b)),
  };
}

/** What a host records when a thread starts, to compare on resume. */
export interface GraphSourceRecord {
  /** The graph the thread last ran on (updated by each resume that finds a different one). */
  hash: string;
  /** Absolute path of the graph file the thread started from. */
  graphPath: string;
  recordedAt: string;
  /**
   * One entry per segment of the thread, oldest first: the run that started it and each
   * resume, with the graph hash that segment ran on. Absent in records from older builds.
   */
  segments?: GraphSourceSegment[];
}

export interface GraphSourceSegment {
  command: "run" | "resume";
  hash: string;
  at: string;
  /** Set on a resume that found a graph different from the previous segment's. */
  changedFrom?: string;
}

/** Segments kept per thread; the oldest are dropped past this. */
export const GRAPH_SOURCE_SEGMENT_CAP = 200;

/** `<root>/runs/<thread>/graph-source.json`, using the run-issues file name rule. */
export function graphSourceRecordPath(root: string, threadId: string): string {
  return path.join(root, "runs", threadId.replace(/[^a-zA-Z0-9._-]+/g, "_"), "graph-source.json");
}

export async function writeGraphSourceRecord(
  root: string,
  threadId: string,
  record: GraphSourceRecord,
): Promise<void> {
  const file = graphSourceRecordPath(root, threadId);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`);
}

export async function readGraphSourceRecord(
  root: string,
  threadId: string,
): Promise<GraphSourceRecord | undefined> {
  try {
    const parsed = JSON.parse(await readFile(graphSourceRecordPath(root, threadId), "utf8")) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as GraphSourceRecord).hash === "string" &&
      typeof (parsed as GraphSourceRecord).graphPath === "string"
    ) {
      return parsed as GraphSourceRecord;
    }
  } catch {
    // Missing or unreadable: the thread predates fingerprints.
  }
  return undefined;
}
