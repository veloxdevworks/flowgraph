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
