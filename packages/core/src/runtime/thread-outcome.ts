/** How a thread's latest run ended, read from its newest checkpoint without changing anything. */
export type ThreadLastRun =
  | {
      status: "failed";
      /** The node error LangGraph stored with the checkpoint. */
      error: string;
      /** When the saver recorded the thread as failed (ISO time); absent when it keeps no thread status. */
      at?: string;
    }
  | {
      status: "completed";
      /** When the run finished (ISO time), from the saver's thread status. */
      at: string;
    };

interface PendingWriteTuple {
  pendingWrites?: Array<[string, string, unknown]>;
}

/**
 * `failed` when the newest checkpoint carries a node error that no later step has superseded, or the
 * saver recorded the thread as failed. `completed` when the saver recorded the thread as finished, with the
 * time. Otherwise `undefined`: the thread is paused at a gate, or the saver keeps no thread status.
 *
 * A failed thread stays resumable. Resuming it makes it active again, so a run that is in flight reports
 * nothing either.
 */
export async function inspectThreadLastRun(saver: object, threadId: string): Promise<ThreadLastRun | undefined> {
  const getTuple = (saver as { getTuple?: (config: unknown) => Promise<PendingWriteTuple | undefined> }).getTuple;
  if (typeof getTuple !== "function") return undefined;
  const saved = await (saver as { savedThreadStatus?: (id: string) => unknown }).savedThreadStatus?.(threadId) as { status?: string; updatedAt?: number } | undefined;
  const at = typeof saved?.updatedAt === "number" ? new Date(saved.updatedAt).toISOString() : undefined;
  const tuple = await getTuple.call(saver, { configurable: { thread_id: threadId } });
  const write = tuple?.pendingWrites?.find(([, channel]) => channel === "__error__");
  if (write) {
    const value = write[2];
    const message = typeof value === "string" ? value : (value as { message?: unknown } | null)?.message;
    return { status: "failed", error: typeof message === "string" ? message : "unknown error", ...(at && saved?.status === "failed" ? { at } : {}) };
  }
  if (saved?.status === "failed") return { status: "failed", error: "unknown error", ...(at ? { at } : {}) };
  if (saved?.status === "finished" && at) return { status: "completed", at };
  return undefined;
}
