/** How a thread's latest run ended, read from its newest checkpoint without changing anything. */
export interface ThreadLastRun {
  status: "failed";
  /** The node error LangGraph stored with the checkpoint. */
  error: string;
}

interface PendingWriteTuple {
  pendingWrites?: Array<[string, string, unknown]>;
}

/**
 * `failed` when the newest checkpoint carries a node error that no later step has superseded.
 *
 * The checkpoint store's thread status (`fg_checkpoint_threads`) only knows
 * active, paused and finished, and a failed run stays resumable, so it keeps the
 * `paused` row. This reads the failure from the checkpoint itself instead.
 */
export async function inspectThreadLastRun(saver: object, threadId: string): Promise<ThreadLastRun | undefined> {
  const getTuple = (saver as { getTuple?: (config: unknown) => Promise<PendingWriteTuple | undefined> }).getTuple;
  if (typeof getTuple !== "function") return undefined;
  const tuple = await getTuple.call(saver, { configurable: { thread_id: threadId } });
  const write = tuple?.pendingWrites?.find(([, channel]) => channel === "__error__");
  if (!write) return undefined;
  const value = write[2];
  const message = typeof value === "string" ? value : (value as { message?: unknown } | null)?.message;
  return { status: "failed", error: typeof message === "string" ? message : "unknown error" };
}
