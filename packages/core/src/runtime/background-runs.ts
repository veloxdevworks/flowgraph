/**
 * Child runs started by `spawn` nodes that are still executing in this process.
 *
 * Keyed by checkpointer instance and child thread id, like in-memory thread claims: the
 * checkpoint is the durable record of a child, this map only says which children have a live
 * invocation here. An entry is removed as soon as its invocation settles, so after a restart
 * (or once a child stops) the map is empty and `spawn` / `await` read the child's checkpoint.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { RunResult } from "../compiler.js";
import { bindEnvironment } from "../environment.js";

/**
 * The async context of module load: no run is active there. A child run starts in it so it is a
 * run of its own and not a nested call of the spawning node (LangGraph keeps the current
 * RunnableConfig in async context and would otherwise checkpoint the child under the parent's
 * task namespace), and so it inherits none of the parent's per-run context (event attribution,
 * usage ledger, secret redaction: the child's own invocation sets up its own). The one exception is
 * the host environment ({@link currentEnvironment}): {@link trackBackgroundRun} re-enters the
 * spawning invocation's environment inside the detached context, so a child sees the parent's
 * environment, provider keys and host-layered secrets included, just as an embedded subgraph
 * does. The child still reads only the secrets its own `secrets:` declares, by any route
 * (`{{ secret.X }}`, `${X}`, apiKeyEnv, a shell `inheritEnv` of a secret name, a skill var), and
 * node policy (`blockSecrets`) still applies; hosts resolve the child's declarations up front
 * (collectSecretDeclarations follows spawn targets). A child that outlives its parent keeps that
 * environment object until it settles.
 */
const detached = AsyncLocalStorage.snapshot();

export interface BackgroundRun {
  readonly threadId: string;
  /** Resolves with the invocation's result. Never rejects. */
  readonly settled: Promise<RunResult>;
  /** Abort the invocation. Its checkpoint stays, as for any aborted run. */
  cancel(reason?: string): void;
}

const live = new WeakMap<object, Map<string, BackgroundRun>>();

/** The live invocation of `threadId` on `saver` in this process, if there is one. */
export function backgroundRun(saver: object, threadId: string): BackgroundRun | undefined {
  return live.get(saver)?.get(threadId);
}

/**
 * Abort the live child run `threadId` on `saver` (started by a `spawn` node in this process).
 * Returns false when no invocation of it is running here. The child's checkpoint stays, as for
 * any aborted run; a later `await` continues it unless the graph cancelled it with
 * `await` + `cancel: true`.
 */
export function cancelBackgroundRun(saver: object, threadId: string, reason?: string): boolean {
  const run = backgroundRun(saver, threadId);
  if (!run) return false;
  run.cancel(reason);
  return true;
}

/**
 * Start (or continue) a child invocation and track it until it settles. Callers check
 * {@link backgroundRun} first; a second start for the same thread while one is live throws.
 */
export function trackBackgroundRun(
  saver: object,
  threadId: string,
  start: (signal: AbortSignal) => Promise<RunResult>,
): BackgroundRun {
  let runs = live.get(saver);
  if (!runs) {
    runs = new Map();
    live.set(saver, runs);
  }
  if (runs.has(threadId)) {
    throw Object.assign(
      new Error(
        `SPAWN_ALREADY_RUNNING: child run "${threadId}" is already running in this process`,
      ),
      {
        code: "SPAWN_ALREADY_RUNNING",
        retryable: false as const,
      },
    );
  }
  const controller = new AbortController();
  const startedAt = Date.now();
  // The child runs detached from the parent's run context but keeps its host environment.
  const startInEnv = bindEnvironment(start);
  const settled = Promise.resolve()
    .then(() => detached(() => startInEnv(controller.signal)))
    .catch((err: unknown): RunResult => ({
      status: "error",
      state: {},
      runId: "",
      threadId,
      error: err instanceof Error ? err : new Error(String(err)),
      durationMs: Date.now() - startedAt,
    }));
  const run: BackgroundRun = {
    threadId,
    settled,
    cancel(reason) {
      if (!controller.signal.aborted) {
        controller.abort(
          Object.assign(new Error(reason ?? "Background child run cancelled"), {
            name: "AbortError",
          }),
        );
      }
    },
  };
  runs.set(threadId, run);
  void settled.then(() => {
    if (runs.get(threadId) === run) runs.delete(threadId);
  });
  return run;
}
