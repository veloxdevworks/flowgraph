import type { ResumeProvenance } from "../context.js";
import { GATE_HISTORY_CHANNEL } from "./state-annotation.js";

/** One accepted gate answer. Kept in order, never overwritten by a later answer at the same gate. */
export interface GateDecision {
  nodeId: string;
  /** The interrupt the answer resolved, when that is unambiguous. */
  interruptId?: string;
  mode: string;
  /** `approve`/`reject`, a review decision, a choice, or `timeout`; absent for free-text and form answers. */
  decision?: string;
  feedback?: string;
  /** Who answered, as the caller said (unverified). */
  actor?: string;
  /** When the answer was applied. */
  resumedAt?: string;
  /** Answer number at this gate (1 for the first). */
  round?: number;
}

function decisionOf(result: Record<string, unknown>): string | undefined {
  if (result["timedOut"] === true) return "timeout";
  if (typeof result["decision"] === "string") return result["decision"];
  if (typeof result["approved"] === "boolean") return result["approved"] ? "approve" : "reject";
  if (typeof result["choice"] === "string") return result["choice"];
  return undefined;
}

/** Reviewer feedback is carried on events up to this long (the gate history keeps all of it). */
export const GATE_EVENT_FEEDBACK_MAX = 2048;

/** What `interrupt.resumed` says about one answered gate; the same names as the gate history entry. */
export interface ResumedGate {
  interruptId: string;
  nodeId?: string;
  decision?: string;
  feedback?: string;
}

/** The node that raised an interrupt (`payload.data.__nodeId`), from its payload. */
export function interruptNodeId(payload: unknown): string | undefined {
  const id = (payload as { data?: { __nodeId?: unknown } } | null | undefined)?.data?.__nodeId;
  return typeof id === "string" ? id : undefined;
}

/**
 * Which answer each answered gate got, read from the raw resume value as the caller sent it: one value
 * for a lone gate, or a map keyed by interrupt id.
 */
export function resumedGates(answered: ReadonlyArray<{ id?: string; value?: unknown }>, resume: unknown): ResumedGate[] {
  const keyed = resume !== null && typeof resume === "object" && !Array.isArray(resume) ? (resume as Record<string, unknown>) : undefined;
  const out: ResumedGate[] = [];
  for (const it of answered) {
    if (typeof it.id !== "string") continue;
    const answer = keyed && Object.hasOwn(keyed, it.id) ? keyed[it.id] : resume;
    const record = answer !== null && typeof answer === "object" && !Array.isArray(answer) ? (answer as Record<string, unknown>) : undefined;
    const decision = record ? decisionOf(record) : typeof answer === "boolean" ? (answer ? "approve" : "reject") : answer === null ? "reject" : undefined;
    const feedback = typeof record?.["feedback"] === "string" ? truncateFeedback(record["feedback"] as string) : undefined;
    const nodeId = interruptNodeId(it.value);
    out.push({ interruptId: it.id, ...(nodeId ? { nodeId } : {}), ...(decision !== undefined ? { decision } : {}), ...(feedback !== undefined ? { feedback } : {}) });
  }
  return out;
}

function truncateFeedback(text: string): string {
  return text.length > GATE_EVENT_FEEDBACK_MAX ? `${text.slice(0, GATE_EVENT_FEEDBACK_MAX)}… [truncated, ${text.length} characters]` : text;
}

export function gateHistoryEntry(
  nodeId: string,
  mode: string,
  result: Record<string, unknown>,
  info: ResumeProvenance | undefined,
): GateDecision {
  const mine = info?.answered.filter((a) => a.nodeId === nodeId) ?? [];
  const decision = decisionOf(result);
  return {
    nodeId,
    ...(mine.length === 1 ? { interruptId: mine[0]!.id } : {}),
    mode,
    ...(decision !== undefined ? { decision } : {}),
    ...(typeof result["feedback"] === "string" ? { feedback: result["feedback"] } : {}),
    ...(info?.actor ? { actor: info.actor } : {}),
    ...(info ? { resumedAt: info.resumedAt } : {}),
    ...(typeof result["round"] === "number" ? { round: result["round"] } : {}),
  };
}

/** The gate answers recorded on a thread, oldest first. */
export async function inspectGateHistory(saver: object, threadId: string): Promise<GateDecision[]> {
  const getTuple = (saver as { getTuple?: (config: unknown) => Promise<{ checkpoint?: { channel_values?: Record<string, unknown> } } | undefined> }).getTuple;
  if (typeof getTuple !== "function") return [];
  const tuple = await getTuple.call(saver, { configurable: { thread_id: threadId } });
  const history = tuple?.checkpoint?.channel_values?.[GATE_HISTORY_CHANNEL];
  return Array.isArray(history) ? (history as GateDecision[]) : [];
}
