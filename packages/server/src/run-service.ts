import * as path from "node:path";
import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { FlowgraphMemorySaver, findArtifacts, resolveGraphWorkspace } from "@flowgraph/core";
import type { Readable } from "node:stream";
import { assertSha256, DEFAULT_ARTIFACT_MAX_BYTES, hasBlob, materializeStaged, putBlob, resolveInWorkspace, storeScopeOf } from "./artifact-store.js";
import {
  compileGraph,
  acquireThreadRun,
  type ThreadRunClaim,
  assertResumeValue,
  createInMemoryMemoryBackend,
  startMemorySweeper,
  resolveGraphInput,
  isInputValidationError,
  readRunIssues,
  createInMemoryGraphNameRegistry,
  createInMemoryThreadOwnerRegistry,
  type CompiledGraph,
  type FlowgraphEvent,
  type GraphNameRegistry,
  type ThreadOwnerRegistry,
  type MemoryBackend,
  type MemoryIdentity,
  type MemoryReviewHooks,
  type MemorySweeper,
  type RunIssue,
  type RunResult,
  MEMORY_SWEEP_MAX_INTERVAL_MS,
  assertNoReservedInput,
  preflightGraphAgents,
  preflightGraphRequires,
  preflightGraphSkills,
} from "@flowgraph/core";
import { maybeSweepPostgres, openPostgresBackend } from "@flowgraph/checkpoint-postgres";
import type { Diagnostic, GraphSpec } from "@flowgraph/spec";
import { rejectClientSecrets, applyServerCredentials } from "./credentials.js";
import {
  parseGraphYaml,
  persistGraph,
  loadPersistedGraph,
  redactExpandedError,
  redactExpandedValues,
  readPersistedGraphYaml,
  readGraphMeta,
  graphStoreClaim,
  updateGraphMeta,
  listPersistedGraphs,
  appendEventJournal,
  loadEventJournal,
  type GraphStoreHooks,
} from "./graph-source.js";
import {
  assertGraphStoreSweepConfig,
  GRAPH_STORE_SWEEP_MAX_AGE_MS,
  startGraphStoreSweeper,
  type GraphStoreSweeper,
} from "./graph-store-sweep.js";
import { buildServerProviders } from "./providers.js";
import { SessionRegistry } from "./session-registry.js";
import { createMetrics, errorFields, log } from "./metrics.js";
import type {
  ControlResult,
  GetStateResult,
  RunDetail,
  RunListItem,
  GraphMeta,
  RunStatus,
  ServerConfig,
  ServerEvent,
  ThreadOwner,
  StartRunRequest,
  StartRunResult,
  ResumeRunRequest,
  WorkerPreflightRequest,
  WorkerPreflightResult,
} from "./types.js";
import { WorkerLabelManager } from "./worker-labels.js";

import { ServerRequestError, TooManyRunsError } from "./errors.js";
import { ErrorMasker, newErrorId, runErrorMessage } from "./event-errors.js";
import { assertUntrustedUploadAllowed, untrustedNodePolicy, type UntrustedUploadOptions } from "./upload-policy.js";
import { authModeOf, createAuthenticator, singleUserPrincipal, type Authenticator, type Principal } from "./identity.js";

/** sqlite memory is optional: the package is loaded only when configured. */
async function loadSqlite(): Promise<typeof import("@flowgraph/checkpoint-sqlite")> {
  try {
    return await import("@flowgraph/checkpoint-sqlite");
  } catch (err) {
    throw new Error(
      `FLOWGRAPH_MEMORY_BACKEND=sqlite needs @flowgraph/checkpoint-sqlite: pnpm add @flowgraph/checkpoint-sqlite (${(err as Error).message})`,
    );
  }
}

const SERVER_MEMORY_HINT =
  "Start the server with FLOWGRAPH_MEMORY_BACKEND=postgres (memory shares DATABASE_URL) or FLOWGRAPH_MEMORY_BACKEND=sqlite, " +
  "plus FLOWGRAPH_ORG.";

/** How long close() waits for runs in flight before aborting them. */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
/** How long aborted runs get to settle before pools are closed anyway. */
const SHUTDOWN_ABORT_GRACE_MS = 2_000;
/** Per pool or store, how long shutdown waits for it to close. */
const SHUTDOWN_CLOSE_TIMEOUT_MS = 5_000;

/** What a RunService takes besides its config; tests replace these. */
export interface RunServiceOptions {
  /** Clock for graph-store sweeps and listing, in ms since the epoch. Default `Date.now`. */
  now?: () => number;
  /** Graph-store test seams, passed to every graph upload. */
  graphStoreHooks?: GraphStoreHooks;
}

export class RunService {
  readonly registry: SessionRegistry;
  readonly metrics = createMetrics();
  /** This server's placement labels (ADR-0020 §6), served on GET /worker/labels. */
  readonly workerLabels: WorkerLabelManager;
  private checkpointer: BaseCheckpointSaver | null = null;
  private checkpointerPromise: Promise<BaseCheckpointSaver> | null = null;
  /**
   * One in-process memory backend for the whole service. compile() runs on every
   * start/resume/getState, so a per-compile store would drop ctx.store data between a
   * run and its own resume. Each compile gets a graph-scoped ctx.store view on it, so
   * graphs never see each other's keys; the backend caps total items.
   */
  private readonly legacyStoreBackend: MemoryBackend = createInMemoryMemoryBackend({ maxItems: 50_000 });
  /** Durable memory for graphs that declare runtime.memory (config.memory.backend postgres | sqlite). */
  private durableMemory: { backend: MemoryBackend; review?: MemoryReviewHooks | undefined } | undefined;
  /** Graph-name ownership: next to durable memory when configured, else process-local. */
  private graphNames: GraphNameRegistry | undefined;
  /**
   * Thread ownership, stored with the checkpoints: Postgres when DATABASE_URL
   * is set, else the sqlite memory file (which then holds the checkpoints
   * too), else process memory (where the in-memory checkpoints live too).
   */
  private threadOwners: ThreadOwnerRegistry | undefined;
  private singleUser: Principal | undefined;
  private sweeper: MemorySweeper | undefined;
  private graphStoreSweeper: GraphStoreSweeper | undefined;
  private closers: Array<() => Promise<void> | void> = [];
  private auth: Authenticator | undefined;
  /** Set by close(): new runs and graph reads are refused from then on. */
  private closing = false;
  private closed: Promise<void> | undefined;
  /** Requests being set up and runs executing, which close() waits for. */
  private readonly inFlight = new Set<Promise<unknown>>();
  /**
   * Meta writes for one thread, chained so a later patch never reads a file
   * the previous write is still replacing.
   */
  private readonly metaWrites = new Map<string, Promise<void>>();
  /**
   * Every meta write not yet settled, with its thread id, whether or not
   * its caller waits for it (resume and continue start theirs without
   * waiting). close() waits for them (up to `closeTimeoutMs`), so once it
   * resolves only a run that never settled after the abort grace can still
   * write to the graph store.
   */
  private readonly pendingMetaWrites = new Map<Promise<void>, string>();

  private get now(): () => number {
    return this.options.now ?? Date.now;
  }

  private get graphStoreMaxAgeMs(): number {
    return this.config.graphStoreSweep?.maxAgeMs ?? GRAPH_STORE_SWEEP_MAX_AGE_MS;
  }

  /** Resolves callers to principals (OIDC, the legacy token, or none), built from config.auth. */
  get authenticator(): Authenticator {
    this.auth ??= createAuthenticator(this.config);
    return this.auth;
  }

  constructor(
    readonly config: ServerConfig,
    private readonly options: RunServiceOptions = {},
  ) {
    assertGraphStoreSweepConfig(config.graphStoreSweep);
    this.workerLabels = new WorkerLabelManager({
      custom: config.workerLabels,
      checkTimeoutMs: config.workerLabelCheckTimeoutMs,
    });
    this.registry = new SessionRegistry(config.eventBufferSize, {
      onPersist: (threadId, event) => {
        return appendEventJournal(config.graphStoreDir, threadId, event);
      },
      loadJournal: (threadId) => loadEventJournal(config.graphStoreDir, threadId),
    });
    applyServerCredentials({
      ...(config.awsRegion ? { awsRegion: config.awsRegion } : {}),
    });
    const memBackend = config.memory?.backend ?? "memory";
    const sweepMs = config.memory?.sweepIntervalMs;
    if (sweepMs !== undefined && !(Number.isInteger(sweepMs) && sweepMs >= 1_000 && sweepMs <= MEMORY_SWEEP_MAX_INTERVAL_MS)) {
      throw new Error(`memory.sweepIntervalMs must be a whole number of milliseconds from 1000 to ${MEMORY_SWEEP_MAX_INTERVAL_MS} (got ${sweepMs})`);
    }
    // Throws on a short key, naming only its length.
    this.errors = new ErrorMasker(config.errorIdKey);
    // With OIDC each caller's token names its org; single-user servers need FLOWGRAPH_ORG.
    if (memBackend !== "memory" && authModeOf(config) !== "oidc" && !config.memory?.identity?.org?.trim()) {
      throw new Error(
        `FLOWGRAPH_MEMORY_BACKEND=${memBackend} needs FLOWGRAPH_ORG: durable memory on the server is owned by one org ` +
          "(and FLOWGRAPH_PROJECT, default \"local\"). Set FLOWGRAPH_ORG, or unset FLOWGRAPH_MEMORY_BACKEND to keep " +
          "process-local memory. Local use with the flowgraph CLI needs neither.",
      );
    }
  }

  async init(): Promise<void> {
    // Clear what crashed writers left in the graph store now, then on a timer.
    this.graphStoreSweeper ??= startGraphStoreSweeper(this.config.graphStoreDir, {
      maxAgeMs: this.graphStoreMaxAgeMs,
      intervalMs: this.config.graphStoreSweep?.intervalMs,
      now: this.now,
    });
    await this.graphStoreSweeper.sweepNow();
    await this.getCheckpointer();
    await this.workerLabels.start();
    if (this.multiUser) {
      // A failure here is not fatal: each replica still copies its own meta owners on first access.
      await this.backfillThreadOwners().catch((err: unknown) => log("error", "thread-owners.backfill failed", errorFields(err)));
    }
    log("info", "run-service ready", {
      checkpoints: this.config.databaseUrl ? "postgres" : this.config.memory?.backend === "sqlite" ? "sqlite" : "memory",
      memory: this.config.memory?.backend ?? "memory",
      graphStoreDir: this.config.graphStoreDir,
    });
  }

  /**
   * Shut down: refuse new runs (503 SERVER_CLOSING), wait up to
   * `shutdownTimeoutMs` for requests and runs in flight, abort what is still
   * running and give it a moment to settle, wait for pending graph-store meta
   * writes, then close durable memory and database pools (the memory sweeper
   * stops first). Once it resolves nothing more is written to the graph
   * store. Safe to call more than once.
   */
  close(): Promise<void> {
    this.closed ??= this.shutdown();
    return this.closed;
  }

  private async shutdown(): Promise<void> {
    this.closing = true;
    this.workerLabels.stop();
    this.sweeper?.stop();
    this.sweeper = undefined;
    // A sweep under way finishes first: nothing is removed from the store after close().
    await this.graphStoreSweeper?.stop();
    const timeoutMs = this.config.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    if (!(await this.drain(timeoutMs))) {
      const running = this.registry.list().filter((s) => s.status === "running" || s.status === "started");
      log("warn", "shutdown.abort", { runs: running.length, timeoutMs });
      for (const s of running) s.abort.abort(new Error("server is shutting down"));
      if (!(await this.drain(SHUTDOWN_ABORT_GRACE_MS))) {
        log("warn", "shutdown.unsettled", { pending: this.inFlight.size });
      }
    }
    const closeMs = this.config.closeTimeoutMs ?? SHUTDOWN_CLOSE_TIMEOUT_MS;
    if (!(await this.settleMetaWrites(closeMs))) {
      log("warn", "shutdown.meta_writes_timeout", { pending: this.pendingMetaWrites.size, threadIds: [...new Set(this.pendingMetaWrites.values())], timeoutMs: closeMs });
    }
    for (const c of this.closers.splice(0).reverse()) {
      let timer: NodeJS.Timeout | undefined;
      const outcome = await Promise.race([
        Promise.resolve()
          .then(c)
          .then(
            () => "closed" as const,
            (err: unknown) => {
              log("warn", "shutdown.close_failed", errorFields(err));
              return "failed" as const;
            },
          ),
        new Promise<"timeout">((r) => {
          timer = setTimeout(() => r("timeout"), closeMs);
        }),
      ]);
      clearTimeout(timer);
      if (outcome === "timeout") log("warn", "shutdown.close_timeout", { timeoutMs: closeMs });
    }
  }

  /** True when everything in flight (including work started meanwhile) settled within `ms`. */
  private async drain(ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (this.inFlight.size > 0) {
      const left = deadline - Date.now();
      if (left <= 0) return false;
      let timer: NodeJS.Timeout | undefined;
      const timedOut = await Promise.race([
        Promise.allSettled([...this.inFlight]).then(() => false),
        new Promise<boolean>((r) => {
          timer = setTimeout(() => r(true), left);
        }),
      ]);
      clearTimeout(timer);
      if (timedOut) return false;
    }
    return true;
  }

  /**
   * Wait for every pending meta write, including ones queued while waiting
   * (an aborted run records its final status). False when some are still
   * pending after `ms`. Meta writes never reject: patchMeta logs failures.
   */
  private async settleMetaWrites(ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (this.pendingMetaWrites.size > 0) {
      const left = deadline - Date.now();
      if (left <= 0) return false;
      let timer: NodeJS.Timeout | undefined;
      const timedOut = await Promise.race([
        Promise.allSettled([...this.pendingMetaWrites.keys()]).then(() => false),
        new Promise<boolean>((r) => {
          timer = setTimeout(() => r(true), left);
        }),
      ]);
      clearTimeout(timer);
      if (timedOut) return false;
    }
    return true;
  }

  private assertOpen(): void {
    if (this.closing) throw new ServerRequestError(503, "SERVER_CLOSING", "The server is shutting down; retry against another instance");
  }

  /** Keep `work` in flight until it settles; close() waits for it. */
  private track<T>(work: Promise<T>): Promise<T> {
    this.inFlight.add(work);
    const done = () => this.inFlight.delete(work);
    work.then(done, done);
    return work;
  }

  private get uploadOptions(): UntrustedUploadOptions {
    return {
      ...(this.config.untrustedHttpAllowHosts ? { allowHosts: this.config.untrustedHttpAllowHosts } : {}),
      ...(this.config.untrustedAllowTools ? { allowTools: this.config.untrustedAllowTools } : {}),
      ...(this.config.untrustedAllowFunctions ? { allowFunctions: this.config.untrustedAllowFunctions } : {}),
    };
  }

  /** True when callers are told apart (OIDC); token and none modes have one principal. */
  get multiUser(): boolean {
    return authModeOf(this.config) === "oidc";
  }

  /** The caller, or the single-user principal when the server has only one. */
  principalFor(principal?: Principal): Principal {
    if (principal) return principal;
    if (this.multiUser) throw new ServerRequestError(401, "AUTH_REQUIRED", "This server identifies callers with OIDC: send an access token");
    this.singleUser ??= singleUserPrincipal(this.config);
    return this.singleUser;
  }

  /**
   * Memory identity for a caller. Multi-user servers scope memory to the token's org,
   * project and subject, and bind threads to the principal; single-user servers keep
   * FLOWGRAPH_ORG / FLOWGRAPH_PROJECT / FLOWGRAPH_USER.
   */
  memoryIdentityFor(principal: Principal): MemoryIdentity | undefined {
    if (this.multiUser) {
      return { org: principal.org, project: principal.project ?? "local", user: principal.subject, principalId: principal.id };
    }
    const id = this.config.memory?.identity;
    if (!id?.org?.trim()) return undefined;
    return { org: id.org, project: id.project, ...(id.user ? { user: id.user } : {}) };
  }

  /**
   * Durable memory for the `/v1/memory` routes, with the caller's identity.
   * 404 MEMORY_NOT_CONFIGURED when the server keeps no durable memory, 403
   * when the caller has no memory identity.
   */
  async memoryHost(caller?: Principal): Promise<{ backend: MemoryBackend; review: MemoryReviewHooks | undefined; identity: MemoryIdentity }> {
    const principal = this.principalFor(caller);
    await this.getCheckpointer();
    if (!this.durableMemory) {
      throw new ServerRequestError(404, "MEMORY_NOT_CONFIGURED", "This server keeps no durable memory (set FLOWGRAPH_MEMORY_BACKEND)");
    }
    const identity = this.memoryIdentityFor(principal);
    if (!identity) throw new ServerRequestError(403, "MEMORY_SCOPE_FORBIDDEN", "No memory identity for this caller (set FLOWGRAPH_ORG)");
    return { backend: this.durableMemory.backend, review: this.durableMemory.review, identity };
  }

  private ownerOf(principal: Principal): ThreadOwner {
    return { id: principal.id, org: principal.org };
  }

  /**
   * Refuse a thread another principal created. Only multi-user servers check.
   * The owner comes from the thread-owner registry stored with the
   * checkpoints, so every replica sharing them agrees, and a lost or wiped
   * graph store does not hand a thread to a new caller. A thread with stored
   * state but no recorded owner is refused, as is any call when the owner
   * cannot be looked up.
   */
  private async checkThreadAccess(
    threadId: string,
    principal: Principal,
    opts: { mustExist?: boolean } = {},
  ): Promise<GraphMeta | null> {
    const meta = await readGraphMeta(this.config.graphStoreDir, threadId);
    const collides = Boolean(meta && meta.threadId !== threadId);
    if (!this.multiUser) {
      if (collides) throw this.threadIdConflict(threadId, meta!);

      return meta;
    }
    const notOwned = () => new ServerRequestError(403, "THREAD_NOT_OWNED", `Thread "${threadId}" belongs to another user`);
    const registry = await this.threadOwnerRegistry();
    const record = await this.ownerLookup(threadId, () => registry.get(threadId));
    if (record) {
      if (record.owner !== principal.id) throw notOwned();
    }
    if (collides) {
      // Thread ids map to file names with unsafe characters replaced ("a/b"
      // and "a_b"). Name the other thread only to its owner.
      if (meta!.owner?.id !== principal.id) throw notOwned();
      throw this.threadIdConflict(threadId, meta!);
    }
    if (record) return meta;
    const live = this.registry.get(threadId);
    const legacy = meta?.owner ?? live?.owner;
    if (legacy) {
      if (legacy.id !== principal.id) throw notOwned();
      // Owner known only from this replica's graph store: record it with the checkpoints.
      const claim = await this.ownerLookup(threadId, () => registry.claim(threadId, legacy.id, legacy.org ?? ""));
      if (claim.owner !== principal.id) throw notOwned();
      return meta;
    }
    if (meta || (live && live.runId)) {
      throw new ServerRequestError(
        403,
        "THREAD_NOT_OWNED",
        `Thread "${threadId}" has no recorded owner (it was stored before this server identified callers); use a new thread id`,
      );
    }
    // No owner anywhere: refuse ids that already have saved state (stored
    // before owners were recorded, or by a host without this registry).
    const checkpointer = await this.ownerLookup(threadId, () => this.getCheckpointer());
    const saved = await this.ownerLookup(threadId, () => checkpointer.getTuple({ configurable: { thread_id: threadId } }));
    if (saved) {
      throw new ServerRequestError(
        403,
        "THREAD_NOT_OWNED",
        `Thread "${threadId}" has saved state but no recorded owner; use a new thread id`,
      );
    }
    if (opts.mustExist) throw new ServerRequestError(404, "THREAD_NOT_FOUND", `No run "${threadId}"`);
    return null;
  }

  /**
   * 409 THREAD_EXISTS when the thread is running here or has a stored run to reconnect to. A thread
   * whose last run failed (`error`) may be started again. Callers have passed `checkThreadAccess`.
   */
  private assertThreadFree(threadId: string, meta: GraphMeta | null): void {
    const live = this.registry.get(threadId);
    const active = Boolean(live && live.runId && this.registry.hasLiveRun(threadId));
    const stored = meta && meta.threadId === threadId && meta.status && meta.status !== "error" ? meta.status : undefined;
    if (!active && !stored) return;
    const status: RunStatus | "unknown" = active ? live!.status : (stored ?? "unknown");
    throw new ServerRequestError(409, "THREAD_EXISTS", `Thread "${threadId}" already exists (status: ${status})`, undefined, {
      threadId,
      status,
      active,
    });
  }

  private threadIdConflict(threadId: string, meta: GraphMeta): ServerRequestError {
    return new ServerRequestError(
      409,
      "THREAD_ID_CONFLICT",
      `Thread id "${threadId}" collides with stored thread "${meta.threadId}"; use another id`,
    );
  }

  /**
   * Persist a meta patch. The file can be gone (a wiped graph store, or a
   * test removing its directory); a failed write is logged and the returned
   * promise still resolves, so it never becomes an unhandled rejection.
   * Patches for one thread run in order. Callers that publish a status wait
   * for the returned promise, so a reader that sees the status opens the
   * finished file. Every patch is tracked until it settles and close() waits
   * for it, including patches whose caller does not wait.
   */
  private patchMeta(threadId: string, patch: Parameters<typeof updateGraphMeta>[2]): Promise<void> {
    const prev = this.metaWrites.get(threadId) ?? Promise.resolve();
    const done = prev
      .then(() => this.writeMeta(threadId, patch))
      .then(
        () => undefined,
        (err: unknown) => {
          log("warn", "graph meta update failed", { threadId, ...errorFields(err) });
        },
      );
    this.metaWrites.set(threadId, done);
    this.pendingMetaWrites.set(done, threadId);
    void done.then(() => {
      this.pendingMetaWrites.delete(done);
      if (this.metaWrites.get(threadId) === done) this.metaWrites.delete(threadId);
    });
    return done;
  }

  /** Apply one meta patch to the graph store. */
  private async writeMeta(threadId: string, patch: Parameters<typeof updateGraphMeta>[2]): Promise<void> {
    await updateGraphMeta(this.config.graphStoreDir, threadId, patch);
  }

  /**
   * Copy thread owners recorded only in this replica's graph-store meta files
   * (threads started before owners were kept with the checkpoints) into the
   * shared thread-owner registry, so other replicas serve those threads to
   * their owners. Idempotent: threads that already have an owner are left
   * alone, and a meta owner that disagrees with the registry is logged, not
   * changed. Runs from init() on multi-user servers. A meta file that cannot
   * be read is counted as `unreadable`, not as a thread without an owner;
   * access to that thread is refused until the file can be read.
   */
  async backfillThreadOwners(): Promise<{ claimed: number; existing: number; conflicts: number; skipped: number; unreadable: number }> {
    const counts = { claimed: 0, existing: 0, conflicts: 0, skipped: 0, unreadable: 0 };
    const registry = await this.threadOwnerRegistry();
    const onUnreadable = () => void counts.unreadable++;
    for (const meta of await listPersistedGraphs(this.config.graphStoreDir, { onUnreadable })) {
      const owner = meta.owner;
      if (!meta.threadId || !owner?.id) {
        counts.skipped++;
        continue;
      }
      const claim = await registry.claim(meta.threadId, owner.id, owner.org ?? "");
      if (claim.created) counts.claimed++;
      else if (claim.owner === owner.id) counts.existing++;
      else {
        counts.conflicts++;
        log("warn", "thread-owners.backfill.conflict", { threadId: meta.threadId });
      }
    }
    if (counts.claimed > 0 || counts.conflicts > 0 || counts.unreadable > 0) log("info", "thread-owners.backfill", counts);
    return counts;
  }

  /** Run an owner lookup; any failure refuses the call rather than guessing. */
  private async ownerLookup<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ServerRequestError) throw err;
      log("error", "thread owner lookup failed", { threadId, ...errorFields(err) });
      throw new ServerRequestError(503, "THREAD_OWNER_UNAVAILABLE", `Cannot check who owns thread "${threadId}" right now; try again`);
    }
  }

  /** The thread-owner registry, opening the checkpoint store first so a durable one is used when configured. */
  private async threadOwnerRegistry(): Promise<ThreadOwnerRegistry> {
    if (!this.threadOwners) await this.ownerLookup("*", () => this.getCheckpointer());
    this.threadOwners ??= createInMemoryThreadOwnerRegistry();
    return this.threadOwners;
  }

  /** Record the caller as the owner of a new thread; refuse when another caller won the claim. */
  private async claimThread(threadId: string, principal: Principal): Promise<void> {
    if (!this.multiUser) return;
    const registry = await this.threadOwnerRegistry();
    const claim = await this.ownerLookup(threadId, () => registry.claim(threadId, principal.id, principal.org ?? ""));
    if (claim.owner !== principal.id) {
      throw new ServerRequestError(403, "THREAD_NOT_OWNED", `Thread "${threadId}" belongs to another user`);
    }
  }

  /** Check a caller may watch a thread's events (multi-user servers refuse unknown threads). */
  async authorizeEvents(threadId: string, principal?: Principal): Promise<void> {
    await this.checkThreadAccess(threadId, this.principalFor(principal), { mustExist: true });
  }

  private graphNameRegistry(): GraphNameRegistry {
    if (!this.graphNames) {
      this.graphNames = createInMemoryGraphNameRegistry();
      if (this.multiUser) {
        log("warn", "graph-names.process-local", {
          message:
            "Graph-name ownership is kept in memory and resets on restart, and replicas do not share it; set DATABASE_URL (or FLOWGRAPH_MEMORY_BACKEND=sqlite for one replica) to store it durably.",
        });
      }
    }
    return this.graphNames;
  }

  /**
   * On multi-user servers a graph name belongs to the first principal in its
   * org that uploads it. The spec only admits lower-case ASCII kebab-case
   * names, so case or Unicode look-alikes of a name cannot be registered.
   */
  private async claimGraphName(spec: GraphSpec, principal: Principal): Promise<void> {
    if (!this.multiUser) return;
    const name = spec.metadata?.name ?? "graph";
    const claim = await this.graphNameRegistry().claim(principal.org, name, principal.id);
    if (claim.owner !== principal.id) {
      throw new ServerRequestError(
        409,
        "GRAPH_NAME_TAKEN",
        `Graph name "${name}" is registered to another user in org "${principal.org}"; rename metadata.name`,
      );
    }
  }

  private useDurableMemory(
    backend: MemoryBackend,
    review: MemoryReviewHooks | undefined,
    sweep?: (intervalMs: number, now: number) => Promise<number>,
  ): void {
    this.durableMemory = { backend, review };
    const intervalMs = this.config.memory?.sweepIntervalMs ?? 3_600_000;
    this.sweeper = startMemorySweeper(backend, {
      intervalMs,
      ...(sweep ? { sweep: (now: number) => sweep(intervalMs, now) } : {}),
      onError: (err) => log("warn", "memory sweep failed", errorFields(err)),
    });
  }

  /**
   * The one checkpoint saver for this service, opened once and shared by every
   * compile: Postgres when DATABASE_URL is set, else the sqlite file when
   * FLOWGRAPH_MEMORY_BACKEND=sqlite (checkpoints, memory, thread owners and
   * graph names in one file), else process memory.
   */
  private async getCheckpointer(): Promise<BaseCheckpointSaver> {
    if (this.checkpointer) return this.checkpointer;
    if (!this.checkpointerPromise) {
      this.checkpointerPromise = (async () => {
        const memBackend = this.config.memory?.backend ?? "memory";
        if (memBackend === "postgres" && !this.config.databaseUrl) {
          throw new Error("FLOWGRAPH_MEMORY_BACKEND=postgres needs DATABASE_URL (memory shares the checkpoint database)");
        }
        if (memBackend === "sqlite") {
          const sqlite = await loadSqlite();
          const file = this.config.memory?.sqlitePath ?? path.join(this.config.graphStoreDir, "memory.db");
          const b = await sqlite.openSqliteBackend({
            path: file,
            ...(this.config.checkpointRetention !== undefined ? { retention: this.config.checkpointRetention } : {}),
          });
          this.closers.push(() => b.close());
          this.useDurableMemory(b.memory, b.review);
          this.graphNames = b.graphNames;
          this.threadOwners = b.threadOwners;
          if (!this.config.databaseUrl) {
            // Checkpoints live in the same file as the thread owners, so an
            // interrupted run survives a restart on the same graph store.
            // DATABASE_URL still wins below: replicas share Postgres.
            this.checkpointer = b.checkpointer;
            return b.checkpointer;
          }
        }
        if (this.config.databaseUrl) {
          // One pool for checkpoints, thread owners and graph names (and
          // memory when FLOWGRAPH_MEMORY_BACKEND=postgres), so every replica
          // sharing the checkpoints shares who owns them.
          const pg = await openPostgresBackend({
            connectionString: this.config.databaseUrl,
            ...(this.config.setupLockTimeoutMs !== undefined ? { setupLockTimeoutMs: this.config.setupLockTimeoutMs } : {}),
            ...(this.config.checkpointRetention !== undefined ? { retention: this.config.checkpointRetention } : {}),
            onPoolError: (err) => log("warn", "postgres idle connection error", errorFields(err)),
          });
          this.closers.push(() => pg.close());
          if (memBackend === "postgres") {
            // Replicas share the database: each interval is claimed by one of
            // them (a little early, so timer drift never skips an interval).
            this.useDurableMemory(pg.memory, pg.review, (intervalMs, now) => maybeSweepPostgres(pg.memory, intervalMs * 0.9, now));
          }
          this.graphNames = pg.graphNames;
          this.threadOwners = pg.threadOwners;
          this.checkpointer = pg.checkpointer;
          return pg.checkpointer;
        }
        // One saver shared by every compile. Letting compileGraph create its own
        // per call gave each start/resume/getState an empty saver, so HITL resume
        // "completed" without running the remaining nodes.
        const cp = new FlowgraphMemorySaver(this.config.checkpointRetention);
        this.checkpointer = cp;
        return cp;
      })();
    }
    return this.checkpointerPromise;
  }

  private async resolveSpec(
    threadId: string,
    yaml: string | undefined,
    principal: Principal,
    extras: { label?: string; status?: RunStatus } = {},
  ): Promise<{ spec: GraphSpec; yaml: string; cwd: string; importsStripped: boolean }> {
    if (yaml) {
      // Untrusted uploads never see the server environment.
      const parsed = parseGraphYaml(yaml, { expandEnv: principal.trusted });
      if (!parsed.spec) {
        const msg = parsed.diagnostics.map((d) => d.message).join("; ");
        const code = parsed.diagnostics.some((d) => d.code === "UPLOAD_IMPORTS_BLOCKED")
          ? "UPLOAD_IMPORTS_BLOCKED"
          : "INVALID_GRAPH";
        throw new ServerRequestError(400, code, `Invalid graph YAML: ${msg}`, parsed.diagnostics);
      }
      if (!principal.trusted) assertUntrustedUploadAllowed(yaml, parsed.spec, this.uploadOptions);
      if (parsed.importsStripped) {
        log("warn", "stripped client imports from uploaded graph", { threadId });
      }
      await this.claimGraphName(parsed.spec, principal);
      // Store and hand back the YAML as uploaded: expanded values never reach
      // the graph store, the session or getRun, and are filled again per run.
      await persistGraph(this.config.graphStoreDir, threadId, yaml, parsed.spec, {
        ...extras,
        owner: this.ownerOf(principal),
        yamlFormat: "raw",
        ...(this.options.graphStoreHooks ? { hooks: this.options.graphStoreHooks } : {}),
      });
      return {
        spec: parsed.spec,
        yaml,
        cwd: this.config.graphStoreDir,
        importsStripped: parsed.importsStripped,
      };
    }

    const persisted = await loadPersistedGraph(this.config.graphStoreDir, threadId, { expandEnv: principal.trusted });
    if (!persisted) {
      throw new Error(
        `No persisted graph for thread "${threadId}". Provide yaml on start/resume.`,
      );
    }
    // Trust is checked again on every run: the author may have lost it since the upload.
    if (!principal.trusted) assertUntrustedUploadAllowed(persisted.yaml, persisted.spec, this.uploadOptions);
    return {
      spec: persisted.spec,
      yaml: persisted.yaml,
      cwd: this.config.graphStoreDir,
      importsStripped: false,
    };
  }

  private async compile(
    spec: GraphSpec,
    cwd: string,
    threadId: string,
    onEvent: (ev: FlowgraphEvent) => void,
    principal: Principal,
    dryRun = false,
  ): Promise<CompiledGraph> {
    try {
      return await this.compileNow(spec, cwd, threadId, onEvent, principal, dryRun);
    } catch (err) {
      throw redactExpandedError(spec, err);
    }
  }

  private async compileNow(
    spec: GraphSpec,
    cwd: string,
    threadId: string,
    onEvent: (ev: FlowgraphEvent) => void,
    principal: Principal,
    dryRun: boolean,
  ): Promise<CompiledGraph> {
    const checkpointer = await this.getCheckpointer();
    const providers = await buildServerProviders(spec, cwd, { dryRun, untrusted: !principal.trusted });
    const identity = this.memoryIdentityFor(principal);
    const graphPath = path.join(cwd, `${threadId.replace(/[^a-zA-Z0-9._-]/g, "_")}.graph.yaml`);
    return compileGraph(spec, {
      hostName: "flowgraph server",
      cwd,
      graphPath,
      checkpointer,
      ...(this.config.checkpointRetention !== undefined ? { checkpointRetention: this.config.checkpointRetention } : {}),
      legacyStoreBackend: this.legacyStoreBackend,
      ...(identity ? { memoryIdentity: identity } : {}),
      ...(principal.trusted ? {} : { nodePolicy: untrustedNodePolicy(this.uploadOptions) }),
      ...(this.durableMemory && identity
        ? { memory: { backend: this.durableMemory.backend, identity, review: this.durableMemory.review } }
        : { memoryUnavailableHint: SERVER_MEMORY_HINT }),
      providers,
      // Dry run: one stand-in answers every provider name, thinking is ignored
      // and schemas are stubbed at every level. It still calls each tool once,
      // as the mock provider did here before.
      ...(dryRun ? { dryRun: { callTools: true } } : {}),
      sinks: [
        (event) => {
          onEvent(event);
        },
      ],
    });
  }

  private admissionError(err: unknown): never {
    const code = (err as { code?: string } | null)?.code;
    const status = code === "THREAD_NOT_FOUND" ? 404
      : code === "THREAD_BUSY" || code === "THREAD_NOT_WAITING" || code === "HISTORICAL_DECISION_REPLAY" ? 409
      : code === "RESUME_MAP_REQUIRED" || code === "RESUME_VALUE_REQUIRED" ? 400 : undefined;
    if (status && code) {
      const threadId = (err as { claim?: { threadId?: string } }).claim?.threadId;
      const message = code === "THREAD_BUSY" ? `Thread ${JSON.stringify(threadId ?? "requested thread")} is busy; retry after the active invocation finishes.` : (err as Error).message;
      throw new ServerRequestError(status, code, message);
    }
    throw err;
  }

  private async controlClaim(threadId: string, mustExist = false): Promise<ThreadRunClaim> {
    try {
      const saver = await this.getCheckpointer();
      const claim = await acquireThreadRun(saver, threadId);
      try {
        if (mustExist && !await saver.getTuple({ configurable: { thread_id: threadId } })) throw new ServerRequestError(404, "THREAD_NOT_FOUND", `No run "${threadId}"`);
        return claim;
      } catch (err) { await claim.release(); throw err; }
    }
    catch (err) { return this.admissionError(err); }
  }

  private async prepareControl(compiled: CompiledGraph, request: Parameters<CompiledGraph["prepare"]>[0], claim: ThreadRunClaim) {
    try { return await compiled.prepare(request, claim); }
    catch (err) { return this.admissionError(err); }
  }

  startRun(req: StartRunRequest, caller?: Principal): Promise<StartRunResult> {
    try {
      this.assertOpen();
    } catch (err) {
      return Promise.reject(err);
    }
    return this.track(this.startRunNow(req, caller));
  }

  private async startRunNow(req: StartRunRequest, caller?: Principal): Promise<StartRunResult> {
    rejectClientSecrets(req.env);
    // Engine bookkeeping channels (__services, __worktrees, ...) are never caller input.
    assertNoReservedInput(req.input, "run input");
    if (!req.threadId?.trim()) throw new Error("threadId is required");
    if (!req.yaml?.trim()) throw new Error("yaml is required");
    const principal = this.principalFor(caller);
    const meta = await this.checkThreadAccess(req.threadId, principal);
    // Past the access check the caller may see this thread (never another principal's), so tell
    // it the thread exists instead of starting over it: a coordinator reconnects rather than re-sends.
    // A claim with no graph file, older than the sweep age, is listed as `error` and the owner
    // may start it again (the create never finished). The file still says `running`.
    let freeMeta = meta;
    if (meta && meta.status !== "error") {
      const claim = await graphStoreClaim(this.config.graphStoreDir, req.threadId, { maxAgeMs: this.graphStoreMaxAgeMs, now: this.now() });
      if (claim === "old") freeMeta = { ...meta, status: "error" };
    }
    this.assertThreadFree(req.threadId, freeMeta);
    await this.claimThread(req.threadId, principal);

    const max = this.config.maxConcurrentRuns ?? 16;
    if (max > 0 && this.registry.activeCount() >= max) {
      throw new TooManyRunsError(max);
    }

    const claim = await this.controlClaim(req.threadId);
    let launched = false;
    try {
      const { spec, yaml, cwd, importsStripped } = await this.resolveSpec(req.threadId, req.yaml, principal, {
        ...(req.label ? { label: req.label } : {}),
        status: "running",
      });
      const graphName = spec.metadata?.name ?? "graph";

      // Staged artifacts (ADR-0020 section 10) become files in this run's workspace before anything starts.
      let runInput = req.input;
      try {
        runInput = await materializeStaged(
          this.config.graphStoreDir,
          this.storeScope(principal),
          resolveGraphWorkspace(spec, cwd),
          req.threadId,
          req.input,
        );
      } catch (err) {
        await this.patchMeta(req.threadId, { status: "error" });
        throw err;
      }

      // Pre-create session so events during compile/run are buffered.
      const placeholder = this.registry.create({
        threadId: req.threadId,
        runId: "pending",
        graphName,
        ...(req.label ? { label: req.label } : {}),
        yaml,
        ...(req.dryRun ? { dryRun: true } : {}),
        owner: this.ownerOf(principal),
      });

      let compiled: CompiledGraph;
      try {
        compiled = await this.compile(spec, cwd, req.threadId, (ev) => {
          this.pushEvent(req.threadId, ev);
        }, principal, Boolean(req.dryRun));
      } catch (err) {
        // Don't leave a "running" placeholder behind for a run that never started.
        if (this.registry.get(req.threadId) === placeholder) this.registry.remove(req.threadId);
        await this.patchMeta(req.threadId, { status: "error" });
        throw err;
      }

      try {
        // Fail before admitting the run; prepare({ mode: "start" }) resolves the raw input once.
        resolveGraphInput(spec, runInput);
      } catch (err) {
        this.registry.remove(req.threadId);
        await this.patchMeta(req.threadId, { status: "error" });
        if (isInputValidationError(err)) {
          throw new ServerRequestError(400, err.code, err.message);
        }
        throw err;
      }

      const prepared = await this.prepareControl(compiled, { mode: "start", options: { threadId: req.threadId, input: runInput ?? {}, onInterrupt: "fail" } }, claim);
      placeholder.runId = compiled.runId;
      this.registry.setStatus(req.threadId, "running");
      this.metrics.recordStart();

      log("info", "run.start", {
        threadId: req.threadId,
        runId: compiled.runId,
        graph: graphName,
      });

      launched = true;
      void this.track((async () => {
        try {
          const result = await prepared.execute({
            signal: placeholder.abort.signal,
            pauseSignal: placeholder.pause.signal,
          });
          await this.applyResult(req.threadId, result);
        } catch (err) {
          const errorId = newErrorId();
          log("error", "run.error", { threadId: req.threadId, errorId, ...errorFields(err) });
          await this.patchMeta(req.threadId, { status: "error" });
          this.registry.setStatus(req.threadId, "error");
          this.metrics.recordResult("error");
          const { message, redacted } = runErrorMessage(err, errorId);
          this.registry.pushEvent(req.threadId, {
            id: `err-${Date.now()}`,
            type: "run.error",
            ts: new Date().toISOString(),
            runId: compiled.runId,
            threadId: req.threadId,
            graph: graphName,
            scope: {},
            data: redacted ? { message, errorId } : { message },
            seq: -1, // numbered by the registry
          });
        }
      })());

      return {
        threadId: req.threadId,
        runId: compiled.runId,
        status: "started",
        ...(importsStripped ? { importsStripped: true } : {}),
      };
    } finally { if (!launched) await claim.release(); }
  }

  /**
   * Masks system error text in what the server sends, with ids keyed by
   * `config.errorIdKey`. Made with the service, so a bad key fails there; each
   * service has its own, with its own key when none is configured.
   */
  private readonly errors: ErrorMasker;

  /** Record an engine event for the thread, with system error text replaced (see {@link ErrorMasker.redactEvent}). */
  private pushEvent(threadId: string, event: ServerEvent): void {
    this.registry.pushEvent(threadId, this.errors.redactEvent(threadId, event));
  }

  /** Content-store scope: one per principal on multi-user servers, shared otherwise. */
  private storeScope(principal: Principal): string {
    return this.multiUser ? storeScopeOf(principal.id) : "";
  }

  /** Largest accepted artifact upload in bytes (`0` = unlimited). */
  get artifactMaxBytes(): number {
    return this.config.artifactMaxBytes ?? DEFAULT_ARTIFACT_MAX_BYTES;
  }

  /** `HEAD /worker/artifacts/:sha256`: does this worker's content store hold the blob? */
  async hasArtifact(sha256: string, caller?: Principal): Promise<boolean> {
    this.assertOpen();
    assertSha256(sha256);
    return hasBlob(this.config.graphStoreDir, this.storeScope(this.principalFor(caller)), sha256);
  }

  /** `PUT /worker/artifacts/:sha256`: stream a blob into the content store, verifying its hash. */
  putArtifact(sha256: string, body: Readable, caller?: Principal): Promise<{ sha256: string; sizeBytes: number; existed: boolean }> {
    try {
      this.assertOpen();
      assertSha256(sha256);
      const principal = this.principalFor(caller);
      return this.track(
        putBlob(this.config.graphStoreDir, this.storeScope(principal), sha256, body, this.artifactMaxBytes).then((r) => ({ sha256, ...r })),
      );
    } catch (err) {
      return Promise.reject(err);
    }
  }

  /**
   * `GET /worker/runs/:threadId/artifacts/:sha256`: the file of an `Artifact` record with that hash in the
   * thread's state. The caller must own the thread; the path is resolved inside the run's workspace only.
   */
  getArtifactFile(threadId: string, sha256: string, caller?: Principal): Promise<{ file: string; sizeBytes: number }> {
    try {
      this.assertOpen();
      assertSha256(sha256);
    } catch (err) {
      return Promise.reject(err);
    }
    return this.track(this.getArtifactFileNow(threadId, sha256, caller));
  }

  private async getArtifactFileNow(threadId: string, sha256: string, caller?: Principal): Promise<{ file: string; sizeBytes: number }> {
    const principal = this.principalFor(caller);
    await this.checkThreadAccess(threadId, principal, { mustExist: true });
    const notFound = () => new ServerRequestError(404, "ARTIFACT_NOT_FOUND", `Thread "${threadId}" has no artifact ${sha256}`);
    const existing = this.registry.get(threadId);
    const { spec, cwd } = await this.resolveSpec(threadId, existing?.yaml, principal).catch(() => {
      throw notFound();
    });
    const compiled = await this.compile(spec, cwd, threadId, () => undefined, principal);
    const state = await compiled.getState(threadId);
    const workspace = resolveGraphWorkspace(spec, cwd);
    for (const rec of findArtifacts(state?.values)) {
      if (rec.sha256 !== sha256) continue;
      const found = await resolveInWorkspace(workspace, rec.path);
      if (found) return found;
    }
    throw notFound();
  }

  /**
   * Worker preflight (ADR-0020 §7): validate and preflight a graph without running it. Parses and
   * polices the upload like `startRun`, then checks node types, input, `requires` binaries, skills,
   * agents and provider credentials on this server. Creates no run, thread, owner or checkpoint.
   */
  preflight(req: WorkerPreflightRequest, caller?: Principal): Promise<WorkerPreflightResult> {
    try {
      this.assertOpen();
    } catch (err) {
      return Promise.reject(err);
    }
    return this.track(this.preflightNow(req, caller));
  }

  private async preflightNow(req: WorkerPreflightRequest, caller?: Principal): Promise<WorkerPreflightResult> {
    assertNoReservedInput(req.input, "run input");
    const yaml = req.yaml?.trim() ? req.yaml : req.spec ? JSON.stringify(req.spec) : "";
    if (!yaml.trim()) throw new Error("yaml is required");
    const principal = this.principalFor(caller);
    const parsed = parseGraphYaml(yaml, { expandEnv: principal.trusted });
    const importsStripped = parsed.importsStripped ? { importsStripped: true as const } : {};
    const diagnostics: Diagnostic[] = [...parsed.diagnostics];
    const done = (): WorkerPreflightResult => ({
      ok: diagnostics.every((d) => d.severity !== "error"),
      diagnostics: diagnostics.map((d) => ({ ...d, message: redactExpandedValues(parsed.spec, d.message) })),
      ...importsStripped,
    });
    if (!parsed.spec) {
      if (!diagnostics.some((d) => d.severity === "error")) {
        diagnostics.push({ severity: "error", code: "INVALID_GRAPH", message: "Graph could not be parsed" });
      }
      return done();
    }
    const spec = parsed.spec;
    if (!principal.trusted) assertUntrustedUploadAllowed(yaml, spec, this.uploadOptions);

    try {
      resolveGraphInput(spec, req.input);
    } catch (err) {
      if (!isInputValidationError(err)) throw err;
      diagnostics.push({ severity: "error", code: "INPUT_INVALID", message: err.message });
    }

    const cwd = this.config.graphStoreDir;
    for (const [name, check] of [
      ["requires", preflightGraphRequires],
      ["skills", preflightGraphSkills],
      ["agents", preflightGraphAgents],
    ] as const) {
      try {
        diagnostics.push(...(await check(spec, { cwd })).diagnostics);
      } catch (err) {
        diagnostics.push({ severity: "error", code: "PREFLIGHT_ERROR", message: `${name} preflight failed: ${err instanceof Error ? err.message : String(err)}` });
      }
    }

    // Building the provider adapters is what checks vendor packages and credentials; nothing is called.
    try {
      await buildServerProviders(spec, cwd, { untrusted: !principal.trusted });
    } catch (err) {
      diagnostics.push({
        severity: "error",
        code: err instanceof ServerRequestError ? err.code : "PROVIDER_UNAVAILABLE",
        message: err instanceof Error ? err.message : String(err),
      });
    }
    return done();
  }

  private async applyResult(threadId: string, result: RunResult): Promise<void> {
    const status =
      result.status === "interrupted"
        ? "interrupted"
        : result.status === "paused"
          ? "paused"
          : result.status === "error"
            ? "error"
            : result.status === "aborted"
              ? "cancelled"
              : "completed";
    // The graph-store file is what later calls use to tell two thread ids
    // that share a filename apart. Publish the status only after that write
    // finishes, so a waiter that sees "interrupted" does not read a file
    // that is still being replaced.
    await this.patchMeta(threadId, { status });
    this.registry.setStatus(threadId, status);
    this.metrics.recordResult(result.status);
    log("info", "run.end", { threadId, status: result.status, runId: result.runId });
  }

  resumeRun(req: ResumeRunRequest, caller?: Principal): Promise<ControlResult> {
    try {
      this.assertOpen();
    } catch (err) {
      return Promise.reject(err);
    }
    return this.track(this.resumeRunNow(req, caller));
  }

  private async resumeRunNow(req: ResumeRunRequest, caller?: Principal): Promise<ControlResult> {
    if (!req.threadId?.trim()) throw new Error("threadId is required");
    // A missing answer is not a denial: refuse it here so every entry point gets the same 400.
    if (req.resume === undefined) throw new ServerRequestError(400, "RESUME_REQUIRED", "resume is required (use false or null to deny)");
    const principal = this.principalFor(caller);
    await this.checkThreadAccess(req.threadId, principal, { mustExist: true });

    const claim = await this.controlClaim(req.threadId, true);
    let launched = false;
    try {
      const existing = this.registry.get(req.threadId);
      const yaml = req.yaml ?? existing?.yaml;
      const { spec, yaml: resolvedYaml, cwd } = await this.resolveSpec(req.threadId, yaml, principal);
      const graphName = spec.metadata?.name ?? "graph";

      const dryRun = Boolean(existing?.dryRun);
      const compiled = await this.compile(
        spec,
        cwd,
        req.threadId,
        (ev) => {
          this.pushEvent(req.threadId, ev);
        },
        principal,
        dryRun,
      );
      // Refuse an unkeyed multi-gate resume here, before a session is created
      // or the run is marked started, so a 400 cannot leave a "started"
      // placeholder or mark the thread error while its gates are still pending.
      // Peek state without applying wait deadlines so a validation failure
      // leaves the thread untouched.
      const pending = (await compiled.getState(req.threadId, { applyWaitTimeouts: false }))?.interrupts ?? [];
      try {
        if (pending.length) assertResumeValue(req.resume, pending, req.threadId);
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === "RESUME_MAP_REQUIRED" || code === "RESUME_VALUE_REQUIRED") {
          const pendingInterruptIds = pending.flatMap(it => it.id ? [it.id] : []);
          const keys = req.resume && typeof req.resume === "object" && !Array.isArray(req.resume) ? Object.keys(req.resume) : [];
          const unknown = pending.length > 1 ? keys.filter(key=>!pendingInterruptIds.includes(key)) : [];
          throw new ServerRequestError(400, code, `${(err as Error).message}${unknown.length ? ` Keys ${unknown.map(key=>JSON.stringify(key)).join(", ")} are not pending interrupt ids.` : ""} Pending interrupt ids: ${pendingInterruptIds.join(", ")}.`, undefined, { pendingInterruptIds });
        }
        throw err;
      }

      const prepared = await this.prepareControl(compiled, { mode: "resume", options: { threadId: req.threadId, resume: req.resume, onInterrupt: "fail" } }, claim);
      const abort = new AbortController();
      const pause = new AbortController();
      let session = this.registry.get(req.threadId);
      if (!session) {
        session = this.registry.create({
          threadId: req.threadId,
          runId: "pending",
          graphName,
          yaml: resolvedYaml,
          owner: this.ownerOf(principal),
        });
      } else {
        session.abort = abort;
        session.pause = pause;
        session.yaml = resolvedYaml;
      }

      session.abort = abort;
      session.pause = pause;
      session.yaml = resolvedYaml;
      session.runId = compiled.runId;
      session.dryRun = dryRun;
      this.registry.setStatus(req.threadId, "running");
      // Not awaited: the run starts now. close() still waits for this write,
      // and the run's final status patch is queued after it.
      void this.patchMeta(req.threadId, { status: "running" });

      // Fire-and-forget like start/continue — resumed execution can be long-running.
      launched = true;
      void this.track((async () => {
        try {
          const result = await prepared.execute({
            signal: abort.signal,
            pauseSignal: pause.signal,
          });
          await this.applyResult(req.threadId, result);
        } catch (err) {
          const errorId = newErrorId();
          log("error", "resume.error", { threadId: req.threadId, errorId, ...errorFields(err) });
          await this.patchMeta(req.threadId, { status: "error" });
          this.registry.setStatus(req.threadId, "error");
          this.metrics.recordResult("error");
          const { message, redacted } = runErrorMessage(err, errorId);
          this.registry.pushEvent(req.threadId, {
            id: `err-${Date.now()}`,
            type: "run.error",
            ts: new Date().toISOString(),
            runId: compiled.runId,
            threadId: req.threadId,
            graph: graphName,
            scope: {},
            data: redacted ? { message, errorId } : { message },
            seq: -1, // numbered by the registry
          });
        }
      })());

      return {
        threadId: req.threadId,
        runId: compiled.runId,
        status: "started",
      };
    } finally { if (!launched) await claim.release(); }
  }

  /**
   * Cancel a thread's run. Refused with 503 SERVER_CLOSING once close() has
   * started, and tracked like resume and continue, so close() waits for a
   * call that was already under way. A run that has completed stays
   * completed: the call changes nothing and answers with its status.
   */
  cancelRun(threadId: string, caller?: Principal): Promise<ControlResult> {
    try {
      this.assertOpen();
    } catch (err) {
      return Promise.reject(err);
    }
    return this.track(this.cancelRunNow(threadId, caller));
  }

  private async cancelRunNow(threadId: string, caller?: Principal): Promise<ControlResult> {
    await this.checkThreadAccess(threadId, this.principalFor(caller), { mustExist: true });
    const session = this.registry.get(threadId);
    if (!session) throw new Error(`No active session for thread "${threadId}"`);
    if (session.status === "completed") return { threadId, runId: session.runId, status: "completed" };
    session.abort.abort();
    await this.patchMeta(threadId, { status: "cancelled" });
    this.registry.setStatus(threadId, "cancelled");
    this.metrics.recordResult("cancelled");
    return { threadId, runId: session.runId, status: "cancelled" };
  }

  /** Pause a thread's run; refused, tracked and a no-op on a completed run, like {@link cancelRun}. */
  pauseRun(threadId: string, caller?: Principal): Promise<ControlResult> {
    try {
      this.assertOpen();
    } catch (err) {
      return Promise.reject(err);
    }
    return this.track(this.pauseRunNow(threadId, caller));
  }

  private async pauseRunNow(threadId: string, caller?: Principal): Promise<ControlResult> {
    await this.checkThreadAccess(threadId, this.principalFor(caller), { mustExist: true });
    const session = this.registry.get(threadId);
    if (!session) throw new Error(`No active session for thread "${threadId}"`);
    if (session.status === "completed") return { threadId, runId: session.runId, status: "completed" };
    session.pause.abort();
    await this.patchMeta(threadId, { status: "paused" });
    return { threadId, runId: session.runId, status: "started" };
  }

  continueRun(threadId: string, yaml?: string, caller?: Principal): Promise<ControlResult> {
    try {
      this.assertOpen();
    } catch (err) {
      return Promise.reject(err);
    }
    return this.track(this.continueRunNow(threadId, yaml, caller));
  }

  private async continueRunNow(threadId: string, yaml?: string, caller?: Principal): Promise<ControlResult> {
    const principal = this.principalFor(caller);
    await this.checkThreadAccess(threadId, principal, { mustExist: true });
    const claim = await this.controlClaim(threadId, true);
    let launched = false;
    try {
      const existing = this.registry.get(threadId);
      const { spec, yaml: resolvedYaml, cwd } = await this.resolveSpec(threadId, yaml ?? existing?.yaml, principal);

      const dryRun = Boolean(existing?.dryRun);
      const compiled = await this.compile(
        spec,
        cwd,
        threadId,
        (ev) => {
          this.pushEvent(threadId, ev);
        },
        principal,
        dryRun,
      );
      const prepared = await this.prepareControl(compiled, { mode: "continue", options: { threadId, onInterrupt: "fail" } }, claim);
      const abort = new AbortController();
      const pause = new AbortController();
      let session = this.registry.get(threadId);
      if (!session) {
        session = this.registry.create({
          threadId,
          runId: "pending",
          graphName: spec.metadata?.name ?? "graph",
          yaml: resolvedYaml,
          owner: this.ownerOf(principal),
        });
      } else {
        session.abort = abort;
        session.pause = pause;
      }

      session.abort = abort;
      session.pause = pause;
      session.yaml = resolvedYaml;
      session.runId = compiled.runId;
      session.dryRun = dryRun;
      this.registry.setStatus(threadId, "running");
      // Not awaited: the run starts now. close() still waits for this write,
      // and the run's final status patch is queued after it.
      void this.patchMeta(threadId, { status: "running" });

      // Fire-and-forget like start (continue can be long-running)
      launched = true;
      void this.track((async () => {
        try {
          const result = await prepared.execute({
            signal: abort.signal,
            pauseSignal: pause.signal,
          });
          await this.applyResult(threadId, result);
        } catch (err) {
          log("error", "continue.error", { threadId, ...errorFields(err) });
          await this.patchMeta(threadId, { status: "error" });
          this.registry.setStatus(threadId, "error");
          this.metrics.recordResult("error");
        }
      })());

      return { threadId, runId: compiled.runId, status: "started" };
    } finally { if (!launched) await claim.release(); }
  }

  getState(threadId: string, yaml?: string, caller?: Principal): Promise<GetStateResult> {
    try {
      this.assertOpen();
    } catch (err) {
      return Promise.reject(err);
    }
    return this.track(this.getStateNow(threadId, yaml, caller));
  }

  private async getStateNow(threadId: string, yaml?: string, caller?: Principal): Promise<GetStateResult> {
    const principal = this.principalFor(caller);
    await this.checkThreadAccess(threadId, principal, { mustExist: true });
    const existing = this.registry.get(threadId);
    const { spec, cwd } = await this.resolveSpec(threadId, yaml ?? existing?.yaml, principal);
    const compiled = await this.compile(spec, cwd, threadId, () => undefined, principal);
    const state = await compiled.getState(threadId);
    // The engine keeps issue text as raised; system error text in it stays server-side.
    return { state: this.errors.maskIssues(threadId, state, "state").value };
  }

  getHistory(threadId: string, yaml?: string, caller?: Principal): Promise<{ history: unknown[] }> {
    try {
      this.assertOpen();
    } catch (err) {
      return Promise.reject(err);
    }
    return this.track(this.getHistoryNow(threadId, yaml, caller));
  }

  private async getHistoryNow(threadId: string, yaml?: string, caller?: Principal): Promise<{ history: unknown[] }> {
    const principal = this.principalFor(caller);
    await this.checkThreadAccess(threadId, principal, { mustExist: true });
    const existing = this.registry.get(threadId);
    const { spec, cwd } = await this.resolveSpec(threadId, yaml ?? existing?.yaml, principal);
    const compiled = await this.compile(spec, cwd, threadId, () => undefined, principal);
    const history = await compiled.getStateHistory(threadId);
    return { history: this.errors.maskIssues(threadId, history, "state history").value };
  }

  async listRuns(caller?: Principal): Promise<RunListItem[]> {
    const principal = this.principalFor(caller);
    // Multi-user servers list only the caller's threads.
    const mine = (owner: ThreadOwner | undefined) => !this.multiUser || owner?.id === principal.id;
    // A thread whose create stopped before its graph was stored lists as
    // `error` once it is older than the sweep age, not as running forever.
    const persisted = await listPersistedGraphs(this.config.graphStoreDir, {
      orphans: { maxAgeMs: this.graphStoreMaxAgeMs, now: this.now() },
    });
    const byId = new Map<string, RunListItem>();
    for (const meta of persisted) {
      if (!mine(meta.owner)) continue;
      const live = this.registry.get(meta.threadId);
      byId.set(meta.threadId, {
        threadId: meta.threadId,
        graphName: live?.graphName || meta.graphName || "graph",
        ...(meta.label || live?.label ? { label: live?.label ?? meta.label } : {}),
        status: live?.status ?? meta.status ?? "completed",
        updatedAt: meta.updatedAt,
        ...(live?.startedAt ? { startedAt: live.startedAt } : {}),
        active: Boolean(
          live && (live.status === "running" || live.status === "started"),
        ),
      });
    }
    for (const live of this.registry.list()) {
      if (byId.has(live.threadId)) continue;
      if (!live.runId) continue;
      if (!mine(live.owner)) continue;
      byId.set(live.threadId, {
        threadId: live.threadId,
        graphName: live.graphName,
        ...(live.label ? { label: live.label } : {}),
        status: live.status,
        updatedAt: live.startedAt,
        startedAt: live.startedAt,
        active: live.status === "running" || live.status === "started",
      });
    }
    return [...byId.values()].sort((a, b) =>
      a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0,
    );
  }

  async getRun(threadId: string, caller?: Principal): Promise<RunDetail | null> {
    await this.checkThreadAccess(threadId, this.principalFor(caller));
    const persisted = await readPersistedGraphYaml(this.config.graphStoreDir, threadId);
    const live = this.registry.get(threadId);
    if (!persisted && !live) return null;
    const meta = persisted?.meta;
    const status = live?.status ?? meta?.status ?? "completed";
    let pendingInterruptIds: string[] = [];
    if (status === "interrupted" || status === "paused") {
      try {
      const principal = this.principalFor(caller);
      const { spec, cwd } = await this.resolveSpec(threadId, undefined, principal);
      const compiled = await this.compile(spec, cwd, threadId, () => undefined, principal);
      pendingInterruptIds = (await compiled.getState(threadId, { applyWaitTimeouts: false }))?.interrupts?.flatMap(it => it.id ? [it.id] : []) ?? [];
      } catch (err) { log("warn", "run.pending_interrupts_unavailable", {threadId,...errorFields(err)}); }
    }
    const failure = status === "error"
      ? [...(await this.getJournal(threadId, caller))].reverse().find((event) => event.type === "run.error")
      : undefined;
    const failureData = failure?.data as { message?: unknown; error?: unknown; code?: unknown } | undefined;
    const message = typeof failureData?.message === "string" ? failureData.message
      : typeof failureData?.error === "string" ? failureData.error : undefined;
    return {
      ...(message ? { error: {
        message,
        ...(typeof failureData?.code === "string" ? { code: failureData.code } : {}),
      } } : {}),
      threadId,
      graphName: live?.graphName || meta?.graphName || "graph",
      ...(live?.label || meta?.label ? { label: (live?.label || meta?.label) as string } : {}),
      status,
      updatedAt: meta?.updatedAt ?? live?.startedAt ?? new Date().toISOString(),
      ...(live?.startedAt ? { startedAt: live.startedAt } : {}),
      active: Boolean(live && (status === "running" || status === "started")),
      yaml: persisted?.yaml ?? live?.yaml ?? "",
      issues: this.readIssues(threadId),
      pendingInterruptIds,
    };
  }

  async listIssues(threadId: string, caller?: Principal): Promise<RunIssue[]> {
    await this.checkThreadAccess(threadId, this.principalFor(caller));
    return this.readIssues(threadId);
  }

  /** In-memory events, or the on-disk journal after a process restart. */
  async getJournal(threadId: string, caller?: Principal): Promise<ServerEvent[]> {
    await this.checkThreadAccess(threadId, this.principalFor(caller));
    const live = this.registry.get(threadId);
    if (live && !live.onDisk && live.events.length > 0) return live.events;
    return loadEventJournal(this.config.graphStoreDir, threadId);
  }

  private readIssues(threadId: string): RunIssue[] {
    try {
      // The issues file keeps the text as raised; clients get system error text masked.
      return this.errors.mask(threadId, readRunIssues(this.config.graphStoreDir, threadId), "issues").value;
    } catch {
      return [];
    }
  }
}
