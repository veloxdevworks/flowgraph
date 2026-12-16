# 07 — Runtime & Execution

This doc covers what happens when a compiled graph runs: compilation handoff, checkpointing, durability, human-in-the-loop (HITL), retries/timeouts, secrets, and the CI-vs-desktop split. The runtime stays thin over LangGraph.js, adding the cross-cutting machinery from [06 — Events & Hooks](./06-events-and-hooks.md).

## 1. From compiled graph to run

`compileGraph()` returns a `CompiledGraph` (a LangGraph `StateGraph.compile()` result plus flowgraph metadata). `runGraph()` executes it:

```ts
const result = await runGraph(compiled, {
  input: { issue },             // initial state, validated against `inputs:` (defaults applied, unknown keys rejected)
  threadId: "issue-123",        // checkpoint/resume key; omitted = a new thread for this run only
  config: { /* per-run overrides */ },
  signal,                       // AbortSignal → run.aborted
  onInterrupt: "prompt",        // how this run answers interrupts (default "fail")
});
// result: { state, status: "completed" | "interrupted" | "paused" | "aborted" | "error", interrupts?, usage, runId }
```

**Run and thread ids.** A start without `threadId`, or with an empty or whitespace-only one (`run()`, `stream()`, `prepare({ mode: "start" })`) is a new run on a new thread: it gets a fresh `runId` and the thread `thread-<runId>`, so calling `run()` twice on one compiled graph never shares checkpointed state, issues or budget between the two calls. Its events carry that `runId`. Pass the same `threadId` to continue one thread across calls. A start with a caller-supplied thread id of the form `thread-run-<uuid>` (what a host that generates its own thread ids passes) uses the embedded `run-<uuid>` as its `runId`, the same as `resume()` and `continueRun()` on that thread. Invocations on any other caller-supplied thread, and `resume()` / `continueRun()` / `step()`, report the compiled graph's `runId` (`compiled.runId`). Every call also gets its own `invocationId` (`inv-<uuid>`, on `result.invocationId` and on each event), so a start and its resumes share a `runId` but never an `invocationId`.

**Input.** Start input is resolved before anything runs: the graph's `input:` values, overlaid by the caller's, then the `inputs:` defaults, coercion and required checks ([02 §2b](./02-graph-spec.md#2b-inputs-run-parameters)). A bad input rejects with `InputValidationError` (code `INPUT_INVALID`). The CLI and the server use the same `resolveGraphInput()`.

Under the hood flowgraph calls LangGraph's `invoke`/`stream` with `{ configurable: { thread_id } }`, wraps each node in the middleware stack, and translates LangGraph stream chunks into flowgraph events.

## 2. Execution modes

| Mode | API | Use |
|---|---|---|
| **invoke** | `runGraph(...)` → final result | CI jobs, scripts: run to completion (or first interrupt) |
| **stream** | `runGraph.stream(...)` → async iterable of events | live UIs, CLI TTY rendering, progress |
| **step** | `runGraph.step(...)` | advance one superstep (debugging, time-travel) |

All three share the same compiled graph and emit the same events.

## 3. Checkpointing & durability

Checkpointing is **first-class in v1**. A checkpointer persists graph state at every superstep (LangGraph's model), keyed by `thread_id`, enabling resume, time-travel, fault tolerance, and HITL.

### Backends

| Backend | Package | Use |
|---|---|---|
| `memory` | core (`MemorySaver`) | tests, ephemeral CI runs |
| `sqlite` | `@flowgraph/checkpoint-sqlite` | desktop/local, single-machine CI artifact (a `.db` file) |
| `postgres` | `@flowgraph/checkpoint-postgres` | shared/durable, multi-worker (later milestone) |
| custom | pass a `BaseCheckpointSaver` instance to `compileGraph` | bring your own (Redis, S3, etc.) |

`runtime.checkpoint.backend` must be `memory`, `sqlite`, or `postgres`; anything else is a load-time schema error. `sqlite` and `postgres` need the host to supply a saver (the CLI does this); `compileGraph` without one throws instead of falling back to memory. Long-term memory (`runtime.memory`) lives in the checkpoint database and follows the same rule; the CLI supplies it for sqlite (see [05 — State and data §8](./05-state-and-data.md)).

```yaml
runtime:
  checkpoint:
    enabled: true
    backend: sqlite
    path: ".flowgraph/checkpoints.db"
    retention:
      maxCheckpoints: 40                 # positive integer; newest checkpoints kept on each branch
      maxInterruptPoints: 8              # non-negative integer; extra interrupt/resume points outside that window
      finishedTtl: null                  # opt-in: delete completed threads after this
      failedTtl: null                    # opt-in: delete failed threads after this
      maxFinishedThreads: null           # opt-in: cap how many completed threads are kept
      activeTtl: 7d                      # with deletion on: an active thread idle this long is treated as abandoned
      dedupeChannels: true               # store each channel version once
      vacuum: auto                       # sqlite incremental vacuum; "always" is a blocking VACUUM
```

Every superstep writes a checkpoint and its pending writes. Without a limit, a long-lived thread keeps that history forever. `runtime.checkpoint.retention` bounds a thread this process runs. The default keeps the newest 40 checkpoints on each branch, plus up to 8 interrupt or resume points outside that window. `maxCheckpoints` must be a positive integer and `maxInterruptPoints` a non-negative integer; anything else is rejected. The leaf of a branch is always kept. Prune deletes only checkpoints it has already listed and chosen to drop, so pending writes for a checkpoint that is not stored yet stay. A run marks its thread active before it reads checkpoint state. A sweep skips a thread this process is still running or has parked at an interrupt, and on a shared database it deletes only when the thread row is still that finished record. If the process stops while the thread is marked active (a crash, a killed container), the row stays active until a sweep treats it as abandoned; see [Abandoned active threads](#abandoned-active-threads). `deleteThread()` always deletes, including a parked thread. One run finishing does not clear another run's parked interrupt. A resumed run releases the park from its earlier pause, so a thread that stops at several interrupts can be swept after the last run finishes. Resuming a checkpoint id that is not stored returns status `error` with `error.code` `CHECKPOINT_PRUNED`. When retention is on, the message says the checkpoint is missing or was pruned. That error does not change the thread's saved status. A run reads the thread's saved status and marks it active in one step, before it reads checkpoint state. If the run stops before it starts, it writes that status back only when the row is still the mark from that step, and it releases its guard token without parking. If the saved status was already active, that write-back does not happen. A status written after that step is left in place. Completed threads are not deleted unless `finishedTtl` or `maxFinishedThreads` is set. Paused, interrupted, and aborted threads are never deleted. A thread whose last run ended with an unrecovered node error is stored as `failed` and kept too, unless `failedTtl` is set (a duration such as `30d`, counted from the failure; `null`, the default, keeps it). A failed thread can still be resumed: resuming marks it `active` again, and it is then `finished` or `failed` by how that run ends. `thread inspect` reports `lastRun` as `{ status: "failed", error, at }` or, for a finished thread, `{ status: "completed", at }`. Checkpoint schema 9 (sqlite; 7 on Postgres) adds the `failed` status and its TTL column. The sqlite migration rebuilds `fg_checkpoint_threads` in one transaction because SQLite cannot change a CHECK constraint. A flowgraph build from before that schema refuses the database at open (`checkpoint schema version N is newer than this flowgraph supports`) instead of writing to it, so upgrade every host that shares the file. Threads this process did not record (older files, or a graph with `retention: false` sharing the database) are left in place. Set `retention: false` to keep the full history for that graph.

A graph's retention overrides the host default field by field. Host options: `createSqliteCheckpointer({ path, retention })`, `openSqliteBackend`, `createPostgresCheckpointer`, `openPostgresBackend`, `compileGraph(spec, { checkpointRetention })`, and on the server `checkpointRetention` / `FLOWGRAPH_CHECKPOINT_RETENTION`. On Postgres a run's active mark takes a transaction-scoped advisory lock on the schema and thread id (`activeMarkLockKey(schema, threadId)`, hashed with `hashtextextended`), so two marks on one thread serialize even before its row exists, and savers on different schemas of one database do not wait on each other. Postgres already versions channel blobs; retention deletes versions no remaining checkpoint references. Sqlite leaves values of 4 KB or less in the checkpoint row. A larger value is stored once in `fg_checkpoint_blobs` when a later checkpoint repeats that version, and that row is stamped `fg-checkpoint-v1`. Pending writes are kept on branch tips and interrupt pins. A checkpoint drops its writes only after a successor row is stored; writes flushed before that row lands stay, so resume can still read the interrupt and the agent replay snapshot stored on it. Deleting a finished thread removes its checkpoints and its `fg_memory_threads` binding. It leaves `fg_thread_owners`, `fg_memory_items`, and `fg_memory_ops` in place, so the thread id stays claimed by the principal that started it and memory replay records stay for the memory sweeper. Reads fill state back in even if dedupe or retention is later turned off. A stock saver or an older flowgraph fails that read instead of returning empty state. A checkpoint schema newer than this build is refused when the file is opened. `fg_memory_*` items are left alone; deleting a thread removes its `fg_memory_threads` binding.

`node scripts/checkpoint-growth-bench.mjs --runs 2000` runs the same small graph with and without retention and prints file size, row counts, and byte totals. Set `FLOWGRAPH_TEST_POSTGRES_URL` to include Postgres.

The adapter interface wraps LangGraph's `BaseCheckpointSaver` (`put`, `putWrites`, `getTuple`, `list`) so any LangGraph checkpointer is usable, and ours add lifecycle events (`checkpoint.write/load`). Redaction of a state delta uses `state:beforeUpdate`.


SQLite stores serialized checkpoint bodies, pending writes and external channel blobs larger than 4 KiB as shared content-addressed chunks. Incremental append/prepend histories reuse unchanged chunks and branch nodes across versions instead of copying the growing state each time. This physical deduplication also applies with `retention: false` or `dedupeChannels: false`; full history and pending writes remain readable. Metadata stays queryable JSON. `sqliteCheckpointStats` reports shared payload storage separately as `chunks` / `chunkBytes`.

Chunk roots commit atomically with their owner rows. Pruning or deleting a thread releases only unused chunks; retained checkpoints, writes and other threads keep their references. Reads verify chunk hashes and sizes and fail with `CHECKPOINT_CHUNK_CORRUPT` if data is missing or changed. Retained states do not depend on pruned checkpoints. Checkpoint schema 8 is forward-only: existing rows remain readable, newly written large rows require this version, and older Flowgraph versions refuse to open the upgraded database. Take a database backup before upgrading if rollback is required. Existing retained rows are not rewritten automatically; retention eventually removes them, or copy history through the saver to compact an archive.

#### Abandoned active threads

With thread deletion on (`finishedTtl` or `maxFinishedThreads` set), a sweep treats an `active` thread row as abandoned once its last activity is older than `activeTtl` (default `7d`; a duration or milliseconds; `null` turns this off). Activity is the active mark a run takes at start and every checkpoint the run writes, so there is no heartbeat: a run that keeps checkpointing refreshes the row as it goes and is never abandoned, however long it runs in total. An abandoned row becomes a finished thread as of its last activity, and `finishedTtl` and `maxFinishedThreads` then decide when it is deleted (with the default `activeTtl` and `finishedTtl: 14d`, a crashed run's thread is deleted 14 days after its last checkpoint; with `finishedTtl: 3d` it is deleted at the first sweep after it has been idle for 7 days). The sweep runs when a saver opens (`prepare()` on sqlite, `setup()` on Postgres) and after finished runs, so a restarted host cleans up what a crashed one left.

The row records the run's own `activeTtl`, `finishedTtl`, and `maxFinishedThreads` when it is marked or checkpointed, so on a shared database another host applies the graph's policy, not its own. Rows stamped before checkpoint schema 4 have no recorded policy and use the sweeping host's. A sweep never reclaims a thread the sweeping process is running itself; the in-memory saver holds every run it has in flight, so there reclaiming only affects a row marked outside a run. Only `active` rows are reclaimed, so another host can see a run on a shared database as alive only through the row. While a run waits in process for an answer (`onInterrupt: "prompt"` or `"approve"` asking `resolveInterrupt`, at a node interrupt or a breakpoint), its row is stored `paused` under the run's own mark, so no host reclaims it however long the answer takes. When the answer comes, the row goes back to `active` with a fresh timestamp, but only if it is still that run's paused row. If the process stops while waiting, the row stays `paused`, like an interrupt with `onInterrupt: "fail"`: it is never deleted by retention and the thread can be resumed. Like a park, a wait pins the thread's head, so it takes one of the `maxInterruptPoints` pins. If the run cannot store the row as waiting, it stops with `error.code` `THREAD_WAIT_NOT_RECORDED` before asking, instead of waiting where another host could reclaim the thread; it does the same if it cannot store the row as active again after the answer. The stopped run then tries to park the row as `paused`. If that write also fails (the database is down), the row stays `active` and is reclaimed after `activeTtl` like a crashed run; the failed park is attached to the run error as `error.parkError`. If the row is no longer this run's when it starts waiting or when the answer comes (another run resumed the thread, a sweep reclaimed it, or it was deleted), the run stops with `error.code` `THREAD_MOVED_ON` without applying the answer and without writing its own status over the row. Neither error changes the checkpoints, so a thread that was not deleted can still be resumed. Nothing stops two hosts from resuming one thread at the same moment, so do not resume a `paused` thread elsewhere while a process may still be waiting on it. The update matches the row as the sweep listed it (status, timestamp, and mark), so a run that marked or checkpointed in the meantime keeps its row. A run that stopped and wakes up later cannot undo a newer run: its restore only matches its own mark and the time of that mark, and a checkpoint write keeps the current mark on an active row instead of clearing it. A row written after the mark is not rolled back; if that run never comes back, a later sweep reclaims it as abandoned. Schema 4 also adds a partial index on active rows' `updated_at`, and the sweep lists only active rows already past their limit, so it does not scan every thread row.

The trade-off: a run on another host whose single step runs longer than `activeTtl` without writing a checkpoint is indistinguishable from a crashed one. Its thread can be finished and, if the finished rules allow, deleted while that step is still running. Keep `activeTtl` well above your longest step (not your longest run), or set it to `null` and remove abandoned threads with `deleteThread`. Checkpoint schema 4 adds `active_ttl_ms` to `fg_checkpoint_threads` on sqlite and Postgres.

Upgrading a shared database: the first new host migrates it to schema 4 under the migration lock, and concurrent openers wait for it. An older flowgraph process that already had the database open keeps running and sweeping afterwards, because the new column is nullable and the new index does not change its queries. An older flowgraph that opens the database after the migration refuses it (`checkpoint schema version 4 is newer than this flowgraph supports`), so do not roll back by restarting old hosts against a migrated database. Until every host is upgraded, rows written by old hosts carry no recorded policy (the sweeping host's `activeTtl` applies), and an old host's run waiting for an answer in process keeps its row `active`, so a new host can reclaim it after `activeTtl`. Finish the rollout, or keep `activeTtl` above the longest human wait, while versions are mixed.

`openSqliteBackend`, `createSqliteCheckpointer`, `openPostgresBackend`, and `createPostgresCheckpointer` accept the same optional `clock` as the savers, for tests.

### Time travel & inspection

Because every superstep is checkpointed, the runtime exposes:

```ts
const history = await compiled.getStateHistory(threadId);                  // list of StateSnapshots
await compiled.resumeFrom({ threadId, checkpointId, resume: true });       // fork/replay from a point
await compiled.step({ threadId });                                         // run exactly one superstep, then pause
```

This powers `flowgraph run --resume`, debugging, and "what if I re-run from here" flows.

## 4. Retries, timeouts, idempotency

Each node is wrapped with retry/timeout policy (graph default, overridable per node):

```yaml
runtime: { retry: { maxAttempts: 2, backoff: exponential, baseMs: 500 }, timeoutDefault: 300s }
# per node:
- id: fetch
  type: http
  retry: { maxAttempts: 5, retryOn: [429, 503] }
  timeout: 30s
```

Precedence is node `retry` / `timeout`, then `runtime.retry` / `runtime.timeoutDefault`. `config.defaults.retry`, `config.defaults.timeout`, and HTTP `with.retry` / `with.timeout` are rejected.

- **Backoff:** `fixed | linear | exponential` with jitter; `baseMs`, `maxMs`, `factor`.
- **retryOn:** error classes / HTTP statuses; non-matching errors fail immediately.
- **Idempotency:** nodes declare `sideEffecting`. On resume after an interrupt, LangGraph **re-runs the interrupted node from its start**, so side-effecting nodes must be idempotent or guarded. The runtime helps via an optional **idempotency key** (`ctx.once(key, fn)` runs `fn` at most once per key per thread, recorded in the checkpoint) so a "create ticket" doesn't double-fire on resume.

## 5. Human-in-the-loop

HITL is built on LangGraph's `interrupt()` + `Command({ resume })` + checkpointer model (verified against current LangGraph.js docs). Three ways a graph pauses:

1. **Dynamic interrupt** — a node (or hook) calls `ctx.interrupt({ reason, kind?, data? })`. Execution suspends; state is checkpointed; the payload surfaces to the caller under the interrupt result.
2. **Static breakpoints** — `interruptBefore` / `interruptAfter` a node, set at compile or per-run (great for debugging / approval gates).
3. **`hitl` nodes** — first-class approve / question / choice / form / review gates in the graph topology.
4. **`workshop` nodes** — one-shot facilitated session contract (agenda + output schema); the client owns the conversation (voice, text, or form) and resumes with `{ output, transcript, coverage, endedReason }`.
5. **`ask_human` tool** — intelligent agents ask clarifying questions mid-loop (opt-in via `tools: [{ function: ask_human }]`).
6. **Service tools** — agents discover and manage background services in the current thread (`list_services`, `service_status`, `start_service`, `stop_service`, `restart_service`). Services started via tools share the same registry/cleanup as the `service` node.
7. **`wait` nodes** — durable pauses for time, signals, conditions, or inbound webhooks (`webhook: true`).

### Interrupt kinds

Each interrupt carries a **kind** so operators know how to answer:

| Kind | Used by | Resume value shape |
|---|---|---|
| `approval` | `hitl` approve mode, tool gates, `permission: ask` | `{ approved: true \| false }` |
| `question` | `hitl` question mode, `ask_human` | `{ answer: "..." }` |
| `choice` | `hitl` choice mode, `ask_human` with choices | `{ choice: "..." }`, the choice string, or its 1-based index. A number (bare or as `choice`) is always an index; a string matches a choice first, then an index |
| `form` | `hitl` form mode | schema-validated object |
| `review` | `hitl` review mode | `{ decision, feedback? }` |
| `workshop` | `workshop` node | `{ output, transcript, coverage, endedReason }` (the node writes these plus `complete`) |
| `custom` | advanced / hook payloads | arbitrary JSON |

A falsy resume value (`false`, `null`, `0`, `""`) is applied as given, from `compiled.resume()`, the CLI's `--resume`, the server's resume endpoints, a webhook POST or `resolveInterrupt`: an approval records `approved: false`, and a choice re-prompts as invalid. With several interrupts pending, a falsy unkeyed value still answers each of them. A truthy unkeyed value is refused with `error.code` `RESUME_MAP_REQUIRED` so it cannot be applied to every gate; pass a map keyed by interrupt id instead. A missing answer is not a denial: `compiled.resume()` with no `resume` value (or `undefined`) while an interrupt is pending rejects with `error.code` `RESUME_VALUE_REQUIRED` and runs nothing, and the server answers a resume request without a `resume` key with 400 `RESUME_REQUIRED`. The same server endpoints answer a truthy unkeyed resume with 400 `RESUME_MAP_REQUIRED` when several interrupts are pending, and leave the thread interrupted.

Two limits apply to falsy answers:

- `resumeFrom()` matches answers to the interrupts at the requested checkpoint. A historical checkpoint that already contains a decision is refused with `HISTORICAL_DECISION_REPLAY`; fork before the gate to make a different decision, and use a separate `replayWorkspace` when side effects may repeat.
- A webhook POST answers only that webhook's own interrupt, whether the body is truthy or falsy.

```yaml
- id: approve-release
  type: hitl
  with:
    mode: approve
    message: "Approve release notes before publishing?"
    output: { to: approval }
```

### Resuming

```ts
// later (could be days later, after process restart) — same threadId
const result = await compiled.resume({
  threadId: "release-42",
  resume: { approved: true, editedNotes: "..." },   // becomes the interrupt()'s return value
});
```

When several branches interrupt in the same superstep, `result.interrupts` lists every pending gate. Resume with a **map keyed by interrupt id** (the `id` on each `InterruptInfo`) so each `interrupt()` call receives its own value:

```ts
const result = await compiled.resume({
  threadId: "fan-out-1",
  resume: {
    [interrupts[0].id]: { approved: true },
    [interrupts[1].id]: { answer: "option B" },
  },
});
```

When several interrupts are pending, a scalar or object whose keys are not interrupt ids is refused with `error.code` `RESUME_MAP_REQUIRED`. A map that includes a key that is not a pending interrupt id is refused with the same code, and the error names the unknown or extra id(s). The same rules apply to `flowgraph resume --resume`. Answering only a subset of the map leaves the remaining gates pending — they re-surface on the next `interrupt.raised` — and any in-process webhook URL for an unanswered gate stays listening. After a wait deadline has passed, a later `resume()` still applies the caller's answers for gates that are not overdue and times out only the overdue interrupt(s).

Static breakpoints (`runtime.hitl.breakpoints.before` / `after`) pause with a synthetic `breakpoint:…` interrupt and no `interrupt()` call. `compiled.resume()` continues past those with LangGraph's null input; the resume payload is ignored.

### Invalid answers: re-prompt, don't brick

LangGraph persists every value a task's `interrupt()` calls consumed and replays them in order when the node re-runs. A node that **throws** after a bad answer would therefore replay that bad answer on every later resume and the thread would be stuck.

`hitl` (choice / form / review) and `workshop` nodes instead validate inside a re-prompt loop (`interruptUntilValid` in `@flowgraph/core`):

1. A resume value that fails validation (JSON Schema, unknown review decision, unknown choice) re-issues the **same** interrupt (same interrupt id, so map-keyed resumes keep working) with extra fields in `payload.data` and on `InterruptInfo`: `validationError`, `attempt` (rejected answers so far), `maxAttempts`. The run returns `status: "interrupted"` as usual; the CLI prints `Previous answer rejected (attempt n of N): …` before prompting again.
2. After `with.maxResumeAttempts` rejected answers (default **3**) the interrupt is raised once more with `exhausted: true`. The engine reports the run as `status: "error"` with a `ResumeAttemptsExhaustedError` (`code: "RESUME_ATTEMPTS_EXHAUSTED"`), emits `node.error` + `run.error`, and returns the pending `interrupts`.
3. The thread is **not** corrupted: `getState(threadId)` still lists the node in `next` and the exhausted interrupt (with its last `validationError`) in `interrupts`. A later valid `resume` — from the same process or after a restart against a durable checkpointer — completes the node. Each further invalid answer fails the run again the same way.

Sibling interrupts are independent: in a `map` fan-out, a bad answer for one item re-prompts only that item; valid answers for other items in the same id-keyed resume are kept.

A `thread_id` + durable checkpointer is what makes "interrupt for approval and resume days later" work ([Vision success criteria](./00-vision.md#7-success-criteria)).

### Interrupt policy per environment

The **same** interrupting graph behaves differently by environment via `onInterrupt`:

| Policy | Behavior | Where |
|---|---|---|
| `prompt` | ask interactively (CLI prompt) and resume inline | desktop |
| `fail` | stop with `status: interrupted`, exit non-zero | CI default |
| `approve` | auto-approve with a default/derived value (use carefully) | trusted CI |
| `webhook` | persist + emit `interrupt.raised`; an external system resumes via API/CLI later | async/CI + ops |

The host sets it: `--on-interrupt` on the CLI, or `onInterrupt` in `run()` / `resume()` options. Without one a run uses `fail`. A graph cannot choose it; `runtime.hitl.onInterrupt` is rejected. The graph author writes the interrupt **once**; operators choose how it resolves per environment.

### GUI / service integration

External systems complete HITL without a terminal prompt:

1. Run the graph with `--on-interrupt fail` (or `webhook`) so it pauses and exits with `status: interrupted`.
2. Poll pending interrupts: `flowgraph resume <graph> --thread <id> --list --json`
3. Resume programmatically: `flowgraph resume <graph> --thread <id> --resume '{"answer":"..."}'` (or a map keyed by interrupt id when several gates are pending)

The same flow is available via the programmatic API: `compiled.getState(threadId)` → read `interrupts` → `compiled.resume({ threadId, resume })`.

For `wait` nodes with `with.webhook: true`, the CLI instead keeps the process
listening for an inbound POST, including under `--on-interrupt fail`. A normal
`hitl` node with `onInterrupt: webhook` does not create an HTTP route. After a
restart against a durable checkpointer, `compiled.getState(threadId)` restores
that thread's pending webhook route. See [PLAT-278](./spikes/PLAT-278-webhook-resume.md)
for the verified restart procedure and current delivery/validation limitations.

```json
{
  "threadId": "release-42",
  "interrupts": [
    {
      "id": "…",
      "kind": "question",
      "reason": "Which Jira project?",
      "choices": null,
      "payload": { "reason": "Which Jira project?", "kind": "question", "data": { "question": "Which Jira project?" } }
    }
  ]
}
```

## 6. Concurrency & parallelism

- LangGraph executes fan-out branches concurrently within a superstep; reducers merge fan-in ([05 §2](./05-state-and-data.md#2-reducers)).
- `map` nodes bound parallelism via `concurrency`. A graceful pause lets admitted items finish and parks queued items before admission. `continueRun` finishes the remainder. While parked or stopped by an error, state inspection and the run result expose finished items in their collect channels; continuing does not append them twice.
- A global `runtime.concurrency` caps simultaneous node executions (protects rate limits / resources).
- Intelligent-node tool calls run within the node; their concurrency is provider-governed.

### Embedded subgraph host capabilities

An in-process `subgraph` borrows the parent's exposed MCP hub, providers and
node policy. Deterministic `mcp` nodes, resource reads and agent MCP tools work
at every embedded level without creating or closing another connection. A host
policy that withholds MCP continues to withhold it in children; a child's
`mcpServers` declaration cannot create additional host connections.

Host `compileGraph` options have an explicit inheritance boundary:

- `runConfig.vars` and `runConfig.defaults` apply throughout the embedded run
  tree. These host overrides win over each child's `config.vars/defaults`, just
  as they do at the root. Parent YAML variables/defaults are not copied into a
  child; pass graph-specific data through `stateMap.in` or node input instead.
  Plain records and arrays (including JSON values) are deeply copied into an
  owned host snapshot and separately for each child, so nested data mutations
  cannot reach caller, parent or sibling configuration. Opaque host values such
  as functions and class instances retain their identity and remain shared;
  accessors are preserved without invoking them during capture. This data copy
  is not an isolation boundary for opaque capabilities supplied by the host.
- Programmatic `hooks` for node, agent, skill, router, state and checkpoint
  phases are registered in each child alongside its own YAML/default hooks,
  retaining their priority and selectors. Selectors use the child's local node
  ids, and any routing directive must name a destination in that child. Parent
  YAML hooks and hooks registered dynamically on a node's hook bus remain local
  to that graph.
- Run and interrupt lifecycle hooks belong to the root invocation and are not
  re-registered in children. Child hooks still receive the root run/thread
  identity through the existing RunnableConfig scope.
- Graph directories, execution workspace resolution, channel definitions,
  skill/agent/subgraph alias maps and other `runConfig` fields remain scoped to
  their declaring graph. In particular, parent-relative aliases are not
  reinterpreted against a child's directory.

The root checkpoint/replay scope continues to own nested execution and resume.
Hosts must supply the approved hub, hooks and overrides again when recompiling
to resume; those live host objects are not serialized into checkpoints. Remote
placement has its own worker capability boundary and does not forward these
in-process objects to another machine.

## 7. Abortion & cancellation

`runGraph({ signal })` wires an `AbortSignal` through nodes (`ctx.signal`), provider calls, and HTTP. On abort: in-flight side-effecting nodes get the signal, a checkpoint is written (so the run is resumable), and `run.aborted` is emitted. `Ctrl-C` in the CLI maps to this.

A node `timeout` fails the attempt with `Node timed out`. The run fails unless a retry succeeds or `on.error` handles it. `http`, `webhook`, `shell`, `script`, `skill`, `mcp`, `service`, and `demo` receive that attempt's abort signal and stop. `image`, `video`, `audio`, and `model3d` receive it too, but a timeout leaves the vendor job running so a retry can re-attach; cancelling the run still cancels the job. There is no hidden 30s limit on `shell` or `script`, and those nodes do not take `with.timeout`.

A node type that stops cleanly declares `capabilities.stopsOnTimeout`. Its `ctx.signal` is per attempt and also aborts on timeout, with the timeout error as `signal.reason` (`isTimeoutError(reason)` tells it from a cancelled run). The engine waits up to 20 seconds for the attempt to stop before it retries or reports the failure, so the two don't overlap. Media declares `receivesTimeoutSignal` instead, so a vendor call that ignores the signal does not hold the run. Nothing retries once the run itself is cancelled.

## 6a. Node placement

A node with [`runsOn`](./02-graph-spec.md#runson-placement) can run on another machine. The machine that starts the run stays the **coordinator** for its whole life; a placed node is sent to a **worker** (any `flowgraph-server` with matching labels), which runs it and returns the result. Design and rationale: [ADR-0020](./adr/0020-node-placement.md).

**Resolution (at compile time, before any node runs).** For each placed top-level node:

1. If this host's labels satisfy `labels` (and `target` is unset or `local`), it runs in-process, exactly as without `runsOn`.
2. Otherwise the first topology target whose live labels match **and** whose worker preflight passes is chosen.
3. Otherwise `fallback: local` runs it in-process.
4. Otherwise `compileGraph` throws `PlacementUnsatisfiedError` (`PLACEMENT_UNSATISFIED`), naming the node, the labels it needed and what each candidate reported.

Without a `topology` and `transport` in `CompileOptions.placement`, only the local host is considered. `flowgraph run --targets <file>` supplies both ([09 — CLI](./09-cli.md#2-flowgraph-run--shipped)). A graph with no `runsOn` does none of this.

**What runs remotely.** A `subgraph` runs as its child graph (`uses:` children are inlined as `spec:`), seeded from `stateMap.in` and merged back through `stateMap.out` and the parent's reducers, exactly as in-process. Any other node runs as a one-node graph: it receives its resolved `input`, and its `outputs.<id>` result is written back through the node's own `output` (auto-save, `to`, `map`). Templates in such a node's `with` can read its `input` but not other parent state; group the node with what it needs in a subgraph if it must see more. `map` and `router` nodes cannot be placed directly; place a subgraph that contains them.

**Child thread id and reconnect.** The child run's thread id is `{parentThreadId}/{nodeId}/{attempt}` (attempt is the 1-based retry attempt). An id over 234 characters fails the node with `PLACEMENT_THREAD_ID_TOO_LONG` before anything is sent. The `{ target, childThreadId }` pair is recorded with `ctx.once` before dispatch; a node that runs again finds the record and **attaches** to the child instead of dispatching again, and a dispatch the worker answers with "already exists" also attaches. The same child id is never dispatched twice. Each retry is a new attempt and so a new child id.

**Events.** The child's events are forwarded into the parent stream nested under the placed node (`scope.parentSpanId` is the node id, as for in-process subgraphs). The child's own `run.*` and interrupt events are not forwarded, and for a non-subgraph node neither are the wrapper node's start/end events, which the parent already emits. Every forwarded event, and the placed node's own `node.start` / `node.end`, carries `scope.placement = { target, childThreadId }`.

**Outcomes.**

| Child ends | Node fails with | Notes |
|---|---|---|
| `completed` | n/a | Final state is merged as above |
| `error` | `REMOTE_NODE_FAILED` | Message names the target and includes the child's error. Normal `retry` applies |
| transport failure (unreachable, stream lost past its reconnects) | `REMOTE_NODE_FAILED` | The next attempt matches that node again and may pick another target |
| `cancelled`, not by this run | `REMOTE_NODE_CANCELLED` | |
| `interrupted` (a gate inside the child) | `PLACEMENT_GATE_UNSUPPORTED` | The paused child is cancelled. Not retried |

**Artifacts.** State holds `Artifact` records ([05](./05-state-and-data.md)), never bytes, so the files move separately, addressed by `sha256` (ADR-0020 section 10). Only artifacts that cross the boundary move; files a node writes and does not return stay on the worker.

- **Stage in (coordinator, before dispatch).** Every `Artifact` record anywhere in the child's input (the seeded child input of a subgraph; the node's resolved input for a wrapped node) is resolved in the coordinator workspace, hashed if it has no `sha256` (streamed), and checked with `HEAD /worker/artifacts/:sha256`. Missing blobs are streamed up with `PUT`; blobs the worker already has are not sent again. The dispatched input carries a **staged reference** instead of the record: `{ ...record, path: "fg-staged:<sha256>/<basename>", staged: true, sha256 }`. Nothing is sent to the worker until every file is resolved, so a missing file fails the node first. A reconnect to a recorded dispatch stages nothing.
- **Materialization (worker, when the run starts).** The server copies each referenced blob to `<workspace>/.flowgraph/artifacts/<childThreadId>/staged/<sha256>/<basename>` and hands the nodes an ordinary record with that workspace-relative `path`. A sha the worker lacks refuses the start (422 `ARTIFACT_NOT_STAGED`), which surfaces as `REMOTE_NODE_FAILED`.
- **Stage out (coordinator, after `completed`).** `Artifact` records in what flows back into the parent (the values `stateMap.out` selects, the merge-back for a subgraph without it, `output.to` / `output.map` results, or `outputs.<nodeId>` for a wrapped node) are downloaded with `GET /worker/runs/:childThreadId/artifacts/:sha256` into `<workspace>/.flowgraph/artifacts/<parentThreadId>/<nodeId>/<basename>`, the sha-256 verified while streaming (written to a temp file, renamed on a match). A file of that name that already holds the same content is reused without a download; different content gets `name-1.ext`, `name-2.ext`. A record that was staged in and comes back unchanged keeps its original coordinator path. The record's `path` is rewritten (workspace-relative, with `/`), and so are the legacy absolute `path` and `extra[].path` of a `demo`-style output that lists the record under `artifacts`.
- **Not staged.** `meta.thumbnail` (a path on the other machine) is dropped on both crossings. Bare path strings and `{ path }` values that are not `Artifact` records are passed as-is. Artifacts in the child's state that do not flow back are never fetched.

| Code | When |
|---|---|
| `ARTIFACT_MISSING` | A record in the input names a file that does not exist in the coordinator workspace, is not a regular file, or resolves outside the workspace (records are graph data, so they cannot be used to upload arbitrary host files). Raised before dispatch; not retried. |
| `ARTIFACT_STAGE_IN_FAILED` | An upload or `HEAD` failed, or the worker refused the bytes (hash mismatch, size limit). The next attempt matches the node again. |
| `ARTIFACT_STAGE_OUT_FAILED` | A download failed, the bytes did not hash to the record's `sha256`, or the record has no `sha256`. The child has already run, so a node `retry` runs it again. |
| `ARTIFACT_NOT_STAGED` | (worker, HTTP 422) A staged reference names a sha the worker does not hold. |

**Abort and timeout.** Aborting the run, or a node `timeout`, cancels the child on the worker if its outcome is not yet known and stops attaching. Placed nodes declare `stopsOnTimeout` so the engine waits for that stop before retrying.

**Current limits.** Gates inside a placed subgraph are not forwarded (`flowgraph validate` warns `PLACEMENT_GATE_NOT_FORWARDED`; at run time the node fails as above). `runsOn.wait` is rejected at validation and at compile time: queueing for a matching worker is not available. Artifact staging is by `sha256` over HTTP only: uploads are not resumable and there is no shared store (`ArtifactStore`, `uri` references), so a coordinator with a short-lived workspace is not supported yet. Only `Artifact` records are staged; a bare path string that crosses the boundary is passed as-is. The parent node holds one long step while the child runs; the coordinator must stay up. Re-matching after a transport failure does not honor `fallback: local`.

## 6b. Background child runs (`spawn` / `await`)

An interrupt pauses the whole thread at the end of the superstep; that is how the runtime works, and a gate cannot be made local to one branch. Work that must keep going while a human gate is open runs as a separate run instead: a [`spawn`](./03-node-types.md#6b-spawn--await--background-child-runs) node starts a child graph on its own thread and returns at once, and a later `await` node attaches to that child and maps its result into the parent. Gates inside the child are ordinary gates on the child's thread.

**Identity.** The child's thread id is `{parentThreadId}/{spawnId}/1`, the scheme placed nodes use for their child runs (§6a). Inside an embedded subgraph the spawn id is qualified by the subgraph node ids above it (`outer.inner.spawnId`). The attempt segment is always `1`: one spawn node has one child per parent thread, and a retry or a loop back to it attaches to the same child. The 234-character limit applies (`SPAWN_THREAD_ID_TOO_LONG`). The spawn records `{ childThreadId, uses, startedAt }` with `ctx.once`; that record, in the parent's state, is the handle `await` reads.

**Who owns the child checkpoint.** The child checkpoints into the parent's checkpointer (the same saver instance) under its own thread id, so it is stored, retained and inspected like any thread, and it takes its own thread admission claim (§10). It does not share the parent's checkpoint, channels, run id or usage ledger. The parent owns only the handle and, once joined, the result. A run without a checkpointer cannot spawn (`SPAWN_NEEDS_CHECKPOINTER`).

**Where it runs.** The child runs in the host process that started it, compiled from its `uses:` file with the parent's host options (providers, node policy, store, memory runtime, MCP hub). The parent's run can end, or stop at a gate, while the child keeps running. The child's events are forwarded to the parent's event bus under the spawn (or await) node, with `scope.childThreadId` set; its own `run.*` and interrupt events are not forwarded.

**Start is idempotent.** Before starting, `spawn` looks for a live invocation of the child in this process, then for the child's checkpoint. Either one means the child already exists, and the spawn attaches (`status: attached` in the handle) instead of starting a second child. This covers a host that dies after the child started but before the spawn's own result was checkpointed: the spawn runs again on recovery and finds the child. The spawn returns only after the child's first node has started, so its first checkpoint exists before the parent records the handle.

**Parent crash or restart.** A child that runs in-process stops when its host stops. Its checkpoint stays. When the parent reaches the `await` (or the spawn runs again), a child that is neither finished nor waiting on a human is continued from its last checkpoint, once, as `continueRun` would. A durable checkpointer that kept the dead process's admission claim refuses that continuation with `THREAD_BUSY` until the claim is released (§10, *Inspecting and recovering an execution claim*); the `await` fails with that code.

**Join.** `await` waits for a live child, reads the child's checkpoint, and applies the child's final state through the node's `output` in the same write that records the join. A re-run of the `await` writes nothing more, so reducers (for example `append`) see the child's result once. A child waiting on a human makes the `await` interrupt the parent (`kind: custom`, `data.childThreadId`, `data.interrupts`). The human answers the child's gate on the child's thread; any resume of the parent then checks the child again.

**Cancel.**

| How | What stops | Afterwards |
|---|---|---|
| `await` with `cancel: true` | The live child, if any | Recorded in the parent's state. A later `await` of that child fails with `SPAWN_CHILD_CANCELLED`; the child is not continued again |
| Aborting the parent run (`signal`) while the child runs in-process | Parent and child | Both keep their checkpoints, as for any abort. A later `await` continues the child |
| `cancelBackgroundRun(checkpointer, childThreadId)` | The child | Same as an abort. An `await` waiting on it fails with `SPAWN_CHILD_CANCELLED`; one that reaches it later continues it |

Ending the parent normally (completed, or stopped at a gate) does not stop the child.

**Outcomes at the `await`.**

| Child | `await` |
|---|---|
| completed | Applies the child's result (only its declared `outputs`, when it has any) |
| waiting on a human gate | Interrupts the parent, as above |
| failed | Fails with `SPAWN_CHILD_FAILED`; a retry continues the child from its last checkpoint |
| cancelled with `await` `cancel: true` | Fails with `SPAWN_CHILD_CANCELLED` |
| no checkpoint for a recorded handle | Fails with `SPAWN_CHILD_MISSING` |

**Current limits.** `spawn` takes a `uses:` file or alias, not an inline `spec`, and neither node can be placed with `runsOn`. A child of a host that exits runs again only when its parent reaches an `await`; nothing resumes orphaned children on host startup. The answer to the parent's wait interrupt is not forwarded to the child.

## 8. Secrets & redaction

- A graph lists the host environment variables it reads as credentials under the top-level `secrets:` ([02 §7a](./02-graph-spec.md#7a-secrets-declared-credentials)). `{{ secret.NAME }}`, `${NAME}`, provider `apiKeyEnv`, skill vars that are secrets, and shell `inheritEnv` names that are secrets read only those names; anything else fails with `SECRET_UNDECLARED` at validation, compile, or (for computed names and names the host resolved as secrets) run time. Each graph reads only its own list: an embedded subgraph and a spawned child declare what they read, even though they run in the parent's environment. An `inheritEnv` name or skill var is a secret when it is a built-in provider key, a provider `apiKeyEnv`, a credential-looking name (a `KEY`, `TOKEN`, `SECRET`, `PAT`, `DSN`… name part, or `PASSWORD`, `CREDENTIAL`, `PRIVATE_KEY` anywhere) or a host-resolved secret ([02 §7a](./02-graph-spec.md#7a-secrets-declared-credentials)); its value is redacted. Other names pass by name, unredacted. Host code reads secrets through `ctx.secrets.get(name)`. The list does not isolate child processes from the files they can reach. Local CLI providers get an allowlisted environment ([08 §2](./08-providers.md#local-cli-providers-kind-cli)).
- Values accessed through `{{ secret.NAME }}` or the secret provider, and sensitive HTTP header values used in a request, are registered without enumerating the host environment. Values shorter than six characters are masked only when they occupy a whole value, so ordinary words and numeric text remain intact; use a redaction pattern for short credentials embedded in text. Returned strings are masked before state updates, checkpoint writes, replay snapshots, event buffering and logging. Configured redaction patterns apply to both state and events. Redaction preserves structured message objects and does not modify the value sent to the child process or HTTP endpoint. Secrets returned under unrelated names without ever being registered cannot be inferred; use secret references and configure patterns for application-specific sensitive data.
- Skills/nodes declare which secrets they need (`env.vars[].secret`); preflight verifies availability without printing values.

```yaml
secrets: [JIRA_TOKEN]
runtime:
  secrets:
    redact:
      patterns: ["tok_[a-z0-9]{24}", "acct-[0-9]{6,}"]
      headers: ["x-service-token"] # added to authorization, cookie, set-cookie, x-api-key, ...
```

Each `redact.patterns` entry is a JavaScript regular expression, matched case-insensitively wherever it occurs (so write `token`, not `(?i)token`). A pattern that is not a valid regular expression, or that can match the empty string anywhere (such as `x*` or `\b`), is an error, `REDACT_PATTERN_INVALID`, reported by `flowgraph validate` and refused at compile, rather than skipped: a skipped pattern would leave its values unredacted. For a subgraph loaded from a file (`uses: ./child.yaml`), loading the parent file reports the child's bad pattern, but compiling the parent does not read the child: the run fails when the subgraph node loads it, before any child node runs.

`redact.headers` adds header names to the built-in list (`authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key`, `api-key`, `x-auth-token`). Values sent under those names by `http`, `webhook` and `demo` nodes, and received under them in a `webhook` response, are redacted. A custom token header is not recognized until it is listed here.

## 9. Run lifecycle (sequence)

```
runGraph()
  ├─ emit run.start; open root OTel span
  ├─ deep preflight (skills env; fail fast)         [skill.preflight]
  ├─ load checkpoint if threadId exists             [checkpoint.load]
  ├─ for each superstep (LangGraph drives):
  │    ├─ for each active node:
  │    │     hooks(node:before) → [retry/timeout]{ span: node.run } → hooks(node:after)
  │    │     emit node.start / node.output / node.end (or node.error)
  │    │     apply state update via reducers         [state.update]
  │    │     write checkpoint                         [checkpoint.write]
  │    ├─ evaluate edges/branches                     [edge.taken / router.decision]
  │    └─ if interrupt raised → persist + surface     [interrupt.raised] → return interrupted
  ├─ emit usage totals
  └─ emit run.end (or run.error / run.aborted); close span
```

### Gate deadlines and reminders

`hitl` and `workshop` gates with `timeout` / `remind` store `deadlineAt` and `remindAt` on the checkpointed interrupt ([03 — hitl](./03-node-types.md#deadlines-and-reminders-timeout-remind)). The engine does not keep a clock for them, because an in-process timer would not survive a restart and a parked Desktop would miss it. The host keeps the clock and calls:

```ts
const sweep = await compiled.sweepGates(threadId, { now: Date.now(), since: lastCheckedAt });
// sweep.reminders: due in (since, now]; each also emitted as `interrupt.remind`
// sweep.expired:   gates answered with { timedOut: true }; each emitted as `interrupt.expired`
// sweep.result:    the run that continued after them
lastCheckedAt = sweep.checkedAt; // persist this
```

- **Reminders** are reported for each `remindAt` in `(since, now]`. The engine stores nothing about them, so the host persists `checkedAt` and passes it back as `since`. That is what keeps a restarted host from repeating them. Each notice has a stable `noticeId` (`<interruptId>:remind:<remindAt>`), so a host that crashes between notifying and saving its watermark can drop the duplicate. A reminder that falls due after its gate's deadline is not reported; the expiry is.
- **Expiry** answers only the overdue gates with `{ timedOut: true }` and continues the run, like a keyed `resume()`; sibling gates stay pending. `interrupt.expired` (`noticeId` `<interruptId>:expired`) is emitted by the run that applies the timeout, under that thread's claim. The timeout consumes the gate, so the event happens once however many hosts sweep. It is also emitted when `getState()`, `resume()` or the `wait` timer apply a timeout, and when a host answers a timed gate with `{ timedOut: true }` itself. If another run holds the thread, the sweep returns `deferred: true` and the next one retries.
- **Workshop.** An expired workshop ends with `endedReason: "timeout"` and `complete: false` and skips schema and `requireCoverage` checks. It needs `allowPartial` or `routes.timeout`; otherwise the node fails with `WORKSHOP_TIMED_OUT`.
- `limits.maxMinutes` on a workshop is still the client's session timer, and it is separate from the gate's `timeout`.

## 10. Failure semantics

After retries and `node:error` hooks, `on.error: fail` (the default) fails the run. `continue` records an issue, produces no node result, and follows normal successors while siblings finish. `route:<nodeId>` selects only the recovery path. A hook `continue` on `node:error` does the same as `on.error: continue`. A hook `fail` fails the node even when `on.error` is `continue`. A hook route is also exclusive. A hook `retry` runs the node once more, through its full `retry.maxAttempts` again; if that run fails too, its error goes to `on.error` (hooks are not asked again), so `route:<nodeId>` still reaches the recovery node and `{{ lastError }}` holds the retry's error. For maps, a hook `retry` re-runs the failed item the same way. Failed items have no collected value; admitted siblings finish before the map's recovery route runs. When several items route to different nodes, the route of the lowest failing item index wins, whatever order the items finish in (before this release the highest index won), and `{{ lastError }}` is that item's error. Inner item policies override the map's policy.

A route (`on.error: route:` or a routing `node:error` hook) records an `ERROR_ROUTED` issue with the failed node's id and the error's code and message (`detail.code`, `detail.error`, `detail.routedTo`). `continue` records `ERROR_SWALLOWED` with the same detail. The node the run goes to, and every later node, reads the latest of these as `{{ lastError }}` in templates (after a map whose items routed, the winning item's issue), `input` and `when`: `{ nodeId, nodeType, code, message, routedTo, at }`, or `null` when no error was recovered. `code` is the error's own code, `NODE_ERROR` when it has none, or `FLOW_FAILED` for a subgraph's `fail`. All issues are also in `{{ issues }}`.

A `fail` node ends the run whatever its `on.error` says. A subgraph node with `on.error: route:<node>` is the exception for its child: a `fail` inside the child goes to `<node>` (see [03 §fail](./03-node-types.md#failure-endings--fail)).

`runtime.recursionLimit` bounds supersteps per invocation, including parallel bookkeeping. Its default is 1,000; choose a smaller positive value for a tighter guard. Resume/continue starts a new invocation and a new counter; this is not a lifetime thread budget. Limit errors use code `RECURSION_LIMIT` and name the graph, pending nodes, and the YAML setting. `retry.retryOn` matches exact error `code`/`status`/`statusCode` values or complete message tokens (`code 7` does not match `code 75`).

Human gates require an explicit `resume` answer; CLI `resume` without `--resume` does not approve a gate. `continueRun`/`step` only continue a graceful pause or breakpoint and reject a pending human decision. `ask_human` choices accept the exact choice value or its one-based numeric index; invalid answers re-prompt with validation feedback. A historical checkpoint that already contains a decision fails with `HISTORICAL_DECISION_REPLAY`; fork before the gate to make a different decision.

Each wait and each timed gate keeps its original deadline across sibling answers and process restarts. Re-entering a completed wait in a new loop round creates a new deadline. `interrupt.raised` is one run-level stop event carrying **all** pending `interrupts`, including already-pending siblings after a partial resume. `newInterruptIds` identifies newly raised/re-prompted gates for notification deduplication. Answered replay calls do not emit a node-level notification. Exhausting validation attempts ends with `run.error`, without an earlier terminal-looking interrupt event.

| Failure | Default behavior | Configurable |
|---|---|---|
| Node throws after retries | `run.error`, non-zero exit, last checkpoint retained | `on.error: continue/route/fail` |
| Skill preflight unmet | fail before running (no side effects) | error vs warn for `optional` deps |
| Provider/tool error | counts as node error (subject to retry) | per-node retry |
| Budget exceeded | `interrupt`/`fail`/`warn` | `runtime.budget.onExceed` |
| Interrupt unresolved (CI) | `status: interrupted`, exit code reserved for it | `onInterrupt` policy |
| Sink/hook (observe) error | isolated; logged as internal diagnostic | `hooks.onError: isolate/fail` |

Deterministic, documented exit codes (see [09 — CLI](./09-cli.md#5-exit-codes)) make flowgraph safe to gate CI on.

### Thread execution admission

A thread has one execution owner at a time. Concurrent `run`, `resume`,
`continueRun`, `step`, streamed runs, callbacks and timeout continuations use
this admission guard. A competitor receives non-retryable `THREAD_BUSY` before
execution or checkpoint bookkeeping. Independent thread ids can run concurrently;
compiled-graph streams contain only the selected invocation's thread events.

SQLite and PostgreSQL savers coordinate through `fg_thread_run_claims`, even
with retention disabled. Schema 5 creates claims; schema 6 adds owner identity
(host, PID, invocation id and optional run/graph ids). Memory/custom savers
without `ThreadRunCoordinator.acquireThreadRun` coordinate within one saver
instance in one process. Custom durable savers should implement that interface
for coordination across processes. Every writer must use the new runtime;
already-running older clients do not participate. A database migrated to schema
6 cannot be reopened by an older runtime that supports only schema 5.

Claims have a random ownership token and no expiry. Normal completion, errors,
interrupts and cancellation release the owner's token. A process crash leaves
the claim in place. Before removing such a claim, stop/reconcile the owning
worker and any external work it started, inspect the checkpoint and vendor
outcome, and release only the inspected ownership token using the supported
CLI/API. A stale timestamp alone does not prove the owner stopped. Automatic
retention skips claimed threads. Explicit recovery parks an active thread so a
subsequent open cannot discard its checkpoint as abandoned. Normal completion
still applies opted-in finished-thread cleanup after releasing the claim.
Checkpoint deletion does not clear execution claims. This prevents concurrent admission; side effects still
need idempotency and crash recovery.

Resuming, continuing or stepping an unknown thread raises `THREAD_NOT_FOUND`
without creating checkpoint or thread metadata rows. Resuming a finished thread
with no pending work raises `THREAD_NOT_WAITING`. Default retention now records
active, paused and finished rows in `fg_checkpoint_threads`; finished rows remain
non-deletable unless a finished-thread deletion policy is configured. With
retention disabled, that optional metadata remains disabled.


### Inspecting and recovering an execution claim

```sh
flowgraph thread inspect graph.yaml --thread issue-123
flowgraph thread release graph.yaml --thread issue-123 --token <inspected-token> --owner-stopped
flowgraph resume graph.yaml --thread issue-123 --resume true
```

Inspection prints JSON with owner identity and the token. Release requires an
explicit attestation that the owner is stopped and its external work has been
reconciled. It refuses a mismatched token and a PID still alive on the same host.
It does not infer that a remote owner is dead or reclaim by age. A legacy claim
without identity requires operator reconciliation too. Hosts can use
`inspectThreadRun(checkpointer, threadId)` and
`releaseThreadRun(checkpointer, threadId, token)` under the same quiescence rule.

A host that changes session metadata before execution should first acquire a
claim with `acquireThreadRun(checkpointer, threadId)` and pass it to
`compiled.prepare({ mode, options }, claim)`. Preparation validates pending work
and answers without starting nodes. Only then should the host mark its session
running or replace cancellation/pause controllers. `prepared.execute(...)`
consumes that admission once; `prepared.release()` cancels a preparation that
was not executed. Foreign, released or reused claims are rejected. The HTTP
server follows this flow and returns 409 for busy/completed controls, 404 for
unknown threads and 400 for invalid/missing human answers, without changing the
active owner's stream or status. Human gates still require explicit answers;
continue/step only advance graceful pauses or static checkpoints.

A background timeout that cannot acquire admission emits a non-terminal
`run.issue` (`WAIT_TIMEOUT_DEFERRED` for a busy owner), rather than silently
vanishing or sending an unrelated `run.error` into the owner's stream. Inspect
the pending deadline and retry once ownership is available.

### SQLite retention cost and legacy checkpoints

Checkpoint schema 7 stores a small `fg_channel_versions` JSON value beside each
SQLite checkpoint. Pruning reads these references rather than deserializing the
retained graph states. Parent-version lookup uses the same metadata. Legacy
retained rows are decoded once, lazily, when a prune needs their references.
Reads and checkpoint formats remain compatible, including deduplicated channel
blobs. Blob GC runs against all current references in the deletion transaction;
if another writer has inserted a row without publishing its metadata yet, GC
keeps the blobs until a later prune. A migrated database cannot be reopened with
an older runtime that supports only an earlier checkpoint schema.

To measure retention overhead locally, build the repository and run
`node scripts/retention-cost-bench.mjs`. It runs an 800-step graph that appends
1 KiB per step with retention off, default retention and a 400-checkpoint window.
Unit regressions count state deserializations rather than imposing a noisy
wall-clock threshold. PostgreSQL CI reruns its integration suite against the
same database after the full test run, guarding fixture reuse and cleanup.

### Usage and budget boundaries

`RunResult.usage`, `run.end`, `run.error`, `run.aborted` and `run.paused` carry
cumulative thread totals: `inputTokens`, `outputTokens`, `totalTokens`, `costUSD`,
`calls`, `unpricedCalls`, `unreportedTokenCalls`, `unknownCalls` and `pendingCalls`. USD totals include
reported prices or media estimates. `unreportedTokenCalls` counts model/provider
operations without reported tokens. A total of zero with pending, unknown or
unpriced calls does not mean the provider charged nothing. Synchronous media
jobs emit `custom.media.job` phase `done` with cost information; media output and
completion events distinguish known/estimated prices.

Graph templates can read current totals as `run.usage`. For example, declare a
`bill` object channel and use `with.output.map.bill: "{{ run.usage }}"` on an
agent to copy usage into graph state. This preserves the provider's original
output shape and avoids parsing events. Ordinary output mappings and later nodes
see usage already recorded for completed calls.

SQLite/PostgreSQL savers persist the ledger in `fg_run_usage` (component schema
`usage: 1`), independently of checkpoint retention. Spending survives an approval
and a new process, retries, errors and finished-thread pruning. All writers must
use the accounting-aware runtime. Memory savers persist for the lifetime of that
saver instance. A custom durable saver needs both `UsageCheckpointStore` and
`ThreadRunCoordinator`; otherwise accounting is process-local to that saver.
Implement `compareThreadUsage` to atomically merge late results across processes.
Totals belong to the thread id; use a new id for a separate budget.

The meter writes a pending receipt before a paid call and durable totals before
a tool can pause execution. A crash leaves the unfinished receipt and the
execution claim for reconciliation. A timeout can return with `pendingCalls > 0`
while an uncooperative vendor call is still running; if it later reports usage,
the ledger is updated. A failed usage write leaves its pending receipt intact.
Without a hard cap, uncertain outcomes produce a warning and visible counts;
new calls can proceed and late results merge without overwriting newer charges.
A custom durable saver without atomic comparison must first reconcile inherited
pending receipts. Hard budgets refuse new calls while earlier usage is uncertain.
Built-in LangChain requests rejected before a response with 401/403/429 or a
connection-refused/DNS error record known zero usage, so node retries still work.
Resets, timeouts, server errors and failures after streaming starts remain uncertain.

Recovery is explicit. Stop the recorded owner and reconcile its external work.
After a crash, inspect and release its execution claim as described above. Then:

```bash
flowgraph usage inspect graph.yaml --thread issue-123
flowgraph usage resolve graph.yaml --thread issue-123 --receipt <inspected-id> --tokens 120 --cost-usd 0.002 --owner-stopped
# Or, only when the provider confirms it was not billed:
flowgraph usage resolve graph.yaml --thread issue-123 --receipt <inspected-id> --not-billed --owner-stopped
```

Report the receipt's full actual usage; any already recorded partial usage is
adjusted rather than charged twice. Reconciliation retains an audit record and
ignores a later response for the same resolved receipt. A legacy ledger without
receipt ids exposes `legacy-unreported`: report only the additional previously
unreported usage for that group, preserving its existing known totals. Partial
reconciliation leaves missing token dimensions visible. The API equivalents are
`inspectThreadUsage` and `resolveThreadUsage`; resolving acquires the thread claim
and refuses a live owner. For host-configured databases, omit the graph and use
`--backend sqlite --path /path/to/checkpoints.db` (or `--backend postgres --path
<connection-string>`) on both `thread` and `usage` commands. No receipt expires
automatically, and no vendor cancellation or exactly-once billing is guaranteed.

With `onExceed: fail|interrupt`, paid calls within a thread are admitted serially.
Budget waits in a fan-out appear as one run-level approval. A single
`{approved: false}` (or a rejection keyed by the displayed interrupt id) denies
every queued budget wait with `BUDGET_DENIED`, while finished item outputs remain
available. Approving admits only one additional paid call; the next call can
raise the gate again. For `onExceed: interrupt`, a completed response is retained
and the gate is raised before the next paid call. Budget messages label USD as
unknown when any completed call is unpriced; the known subtotal is not total spend.
Known media estimates that exceed remaining USD are rejected before purchase.
Built-in LangChain loops check actual spend between calls, including summary and
structured-finalization calls, so fanout cannot multiply the number of admitted
unknown-price calls. A first call with unknown final usage may exceed a cap by
that call's response; configure provider/context limits too. Opaque SDK/legacy
providers have one admission boundary per provider operation, which may contain
multiple internal model calls. `warn` deliberately permits continued work and
concurrency. Exceeded-budget messages preserve small cost differences instead of
rounding to four decimal places.

#### Prices for providers that report tokens only

LangChain vendors and Cursor report tokens but no USD price. List your rates
under `runtime.budget.prices` so `maxUSD` can cap those calls:

```yaml
runtime:
  budget:
    maxUSD: 2
    onExceed: fail
    prices:
      grok-4-fast:        { inputPerMTok: 0.2, outputPerMTok: 0.5 }  # a model id
      cursor:             { inputPerMTok: 3,   outputPerMTok: 15 }   # a providers: name
```

Rates are USD per million tokens. A call is priced by its model (the node's
`model`, else the provider's `model`, else `config.defaults.model`), then by its
provider's name. A price the provider reports always wins. A call that reports
only a total, not input and output tokens, is charged at the higher of the two
rates, so the cap errs towards stopping early. Flowgraph ships no
vendor price list, because vendor prices change without notice and a stale
built-in number would make a cap look safer than it is. Copy current rates from
the vendor's pricing page. Validation warns with `BUDGET_USD_UNPRICED` for a
LangChain or Cursor node under `maxUSD` whose model and provider have no price,
including a node that names the built-in `cursor` provider with no `providers:`
entry, and names the key to add. Context-summary calls are not priced from the table.

A table price is only as accurate as the token counts behind it. The Cursor
adapter currently estimates tokens from text length (about four characters per
token) and cannot see thinking or tool traffic, so Cursor costs, and a `maxUSD`
cap on Cursor calls, are estimates that can run low. Leave headroom, or add
`maxTokens`, until Cursor reports real usage.

The `mock` and dry-run providers report a known cost of zero, so a `maxUSD`
budget on a test or dry run neither warns about unpriced calls nor counts them.
With `onExceed: fail`, the call that crosses `maxUSD` finishes (its output and cost
are kept) and the next paid call stops the run with `BUDGET_EXCEEDED`.

### Inspectable diagnostics and public messages

`Diagnostic.file` identifies an agent definition's declaring `AGENT.md`; `path`
identifies its front-matter field. YAML parse failures return diagnostics instead
of escaping as graph-level exceptions. Custom reducer failures name the channel
and reducer. Shell failures name the node and keep the last 500 characters of
stderr (or stdout when stderr is empty).

Interrupt replay attachments remain private checkpoint data. Public interrupt
payloads omit `__agentReplay`; normal resume still restores the private snapshot.
Message channels retain LangChain message objects for reducer/provider fidelity.
Use the exported `fromStoredMessage` helper to inspect/reuse a provider-neutral
`ContextMessage` with `role`, `content`, `toolCalls` and `toolCallId`. It accepts
both runtime message objects and their LangChain JSON constructor form (such as
HTTP/JSONL state snapshots), without loading or evaluating constructors. For example:

```ts
import { fromStoredMessage } from "@flowgraph/core";
const messages = (result.state.messages as unknown[])
  .map(fromStoredMessage).filter(message => message !== undefined);
```

CLI state patching and dynamic computed routing remain separate capability work.
Use a new run with explicit inputs, or registered function/router logic, for those
workflows today; historical resume is not a state-editing API.

### Recovering completed agent and shell steps

Built-in SQLite/PostgreSQL checkpointers persist model responses and finished
agent tool results in `fg_run_replay` (`replay: 1` component schema). Writes finish
before a tool/model step can advance. Thread, graph, checkpoint task, namespace
and nested node path identify each record: a new loop round gets new records.
Legacy private interrupt snapshots are seeded atomically before an upgraded
continuation can advance, preserving completed steps if that continuation crashes.
Memory savers retain replay for that saver instance; custom durable savers need
`ReplayCheckpointStore`, including atomic initialization and `compareThreadReplay`. All workers
sharing a thread must use this runtime. Durable SQL records survive checkpoint
pruning and are removed when the thread's checkpoint data is deleted. Memory
replay records last for the saver instance's lifetime.

After a SIGKILL, first stop/reconcile the owner and external work, inspect its
execution claim and release the exact token. Resume then reuses completed model
and tool steps rather than paying for them or applying their effects again.
The request identity must still match; changing an agent request while recovering
returns `REPLAY_MISMATCH`. Pending/unknown usage still needs the separate usage
receipt reconciliation described above. SDKs that hide their internal model or
native-tool loop expose only their adapter's replay boundaries.

A tool or shell operation can finish externally before its result is saved.
Such a record has an explicit unfinished receipt and resume raises
`TOOL_OUTCOME_UNCERTAIN` / `SHELL_OUTCOME_UNCERTAIN`. It never silently runs that
operation again.

Function/node tool handlers receive the attempt's timeout/cancellation signal. If a tool settles
by rejecting after that signal, its receipt is cleared before retry or explicit
continuation. Tools must finish their abort cleanup before rejecting. A tool
that ignores cancellation keeps its pending receipt until it settles or is
explicitly reconciled, so a competing attempt cannot repeat it.
Delivering the signal does not delay a node timeout while an uncooperative model
call keeps running; its late usage is still recorded separately.
The MCP adapter does not forward cancellation to a remote call: an in-flight MCP
operation remains uncertain until its result arrives or an operator reconciles it.

Inspect and resolve only after stopping/reconciling its owner:

```bash
flowgraph replay inspect graph.yaml --thread issue-123
flowgraph replay resolve graph.yaml --thread issue-123 --task '<exact-task-key>' --slot '<slot>' --receipt '<id>' --result '<recovered-result-json>' --owner-stopped
# Only when confirmed stopped and not applied:
flowgraph replay resolve graph.yaml --thread issue-123 --task '<exact-task-key>' --slot '<slot>' --receipt '<id>' --not-applied --owner-stopped
```

Shell results have `{ "stdout": "...", "stderr": "...", "exitCode": 0 }` shape.
The command supports host database overrides and acquires thread admission.
Stale receipts or a late completion cannot overwrite a reconciled result.
Ordinary failed-command retries remain explicit retry policy behavior. Process
groups stop shell children on normal abort/timeout on POSIX, but cannot guarantee
cleanup when the engine itself receives SIGKILL. The durable unfinished-operation
guard prevents a competing resume; there is no claim of exactly-once external
execution. An orphan may already have applied part of an effect.

Historical `resumeFrom` / CLI `resume --from` differs from continuation at the
current head. Replaying a historical side-effecting graph requires a separate
`replayWorkspace` / `--replay-workspace <dir>`. The selected directory is recorded privately on that branch before nodes run, so later resumes (including after restarting the process) keep using it. An explicit `replayWorkspace` on a later invocation replaces the saved directory. Relative outputs go there, preserving
the source workspace's files; explicit node workspace/cwd escapes are refused.
Graph references still resolve from their declaring files. Copy any needed inputs
into the new workspace. This is not a sandbox for arbitrary code or absolute
paths embedded in commands: review those paths and external effects before
choosing historical replay. It does not create an immutable fork record or a
state-patching API.


Individual LangChain model requests default to a two-minute deadline and emit `custom.agent.waiting` every 15 seconds while waiting. The deadline resets for each request in a tool loop and does not cap whole coding-agent sessions. Programmatic providers can override it with `createLangChainProvider(model, {requestTimeoutMs: ...})`, or disable it with `null`. Explicit node `timeout` and `runtime.timeoutDefault` still bound entire nodes. A timed-out in-flight request can have been billed: its usage remains unknown until the provider reports it or an operator reconciles it.

Model routers use the same usage ledger and budgets as agents. Structured-output requests use non-strict schema transport so ordinary JSON Schemas remain accepted; Flowgraph still validates the returned result against the original schema. Definite pre-acceptance HTTP 400/401/403/404/405/413/415/422/429 responses from a single model request count as known zero usage; streams that already started and opaque multi-call adapters remain conservative.

Hard USD budgets admit independent requests concurrently when each has a known cost estimate and the remaining headroom covers all outstanding reservations. Unknown costs and token caps keep serial admission. Each budget-interrupt approval admits one additional paid call, as stated in the prompt. `maxUSD` caps known prices only; an unpriced model still needs token limits or provider pricing to bound spend. Internal cancellation before submission removes an unstarted receipt or intent; an accepted or uncertain in-flight call is retained for honest recovery.
