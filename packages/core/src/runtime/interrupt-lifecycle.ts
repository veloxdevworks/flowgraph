import { replayNodeKey, type ReplayStore, type RunScope } from "../providers/replay-cache.js";

const DEADLINE = "interrupt.deadline";
const REMIND = "interrupt.remind";
export function preserveInterruptDeadline(
  scope: RunScope | undefined,
  nodeId: string,
  data: Record<string, unknown>,
): void {
  if (!scope) return;
  const key = replayNodeKey(scope.path, nodeId);
  if (typeof data.deadlineAt === "string") {
    const saved = scope.replay.get(key, DEADLINE);
    if (typeof saved === "string") data.deadlineAt = saved;
    else scope.replay.set(key, DEADLINE, data.deadlineAt);
  }
  // A re-prompted gate keeps the reminders of its first prompt.
  if (Array.isArray(data.remindAt)) {
    const saved = scope.replay.get(key, REMIND);
    if (Array.isArray(saved)) data.remindAt = saved;
    else scope.replay.set(key, REMIND, data.remindAt);
  }
}

export function finishInterruptDeadline(scope: RunScope | undefined, nodeId: string): void {
  if (!scope) return;
  scope.replay.delete(replayNodeKey(scope.path, nodeId), DEADLINE);
  scope.replay.delete(replayNodeKey(scope.path, nodeId), REMIND);
}

/** Preserve deadlines from older top-level checkpoints without replay entries. */
export function seedInterruptDeadlines(
  replay: ReplayStore,
  values: unknown[],
  roots: Array<((id: string) => boolean) | undefined>,
): void {
  values.forEach((value, i) => {
    const data = (value as { data?: Record<string, unknown> } | undefined)?.data;
    if (
      typeof data?.__nodeId !== "string" ||
      (typeof data.deadlineAt !== "string" && !Array.isArray(data.remindAt)) ||
      !roots[i]?.(data.__nodeId)
    )
      return;
    const key = replayNodeKey([], data.__nodeId);
    if (typeof data.deadlineAt === "string" && replay.get(key, DEADLINE) === undefined) replay.set(key, DEADLINE, data.deadlineAt);
    if (Array.isArray(data.remindAt) && replay.get(key, REMIND) === undefined) replay.set(key, REMIND, data.remindAt);
  });
}

export function interruptFingerprint(info: {
  id?: string;
  reason?: string;
  payload?: unknown;
}): string {
  return JSON.stringify([info.id, info.reason, info.payload], (key, value) =>
    key.startsWith("__") || key === "webhookUrl" ? undefined : value,
  );
}
