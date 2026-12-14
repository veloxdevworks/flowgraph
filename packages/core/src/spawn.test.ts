import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import yaml from "yaml";
import { MemorySaver } from "@langchain/langgraph";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph, type RunResult } from "./compiler.js";
import { registerFunction } from "./nodes/function.js";
import { spawnAwaitDiagnostics } from "./nodes/spawn.js";
import { backgroundRun, cancelBackgroundRun } from "./runtime/background-runs.js";
import { currentEnvironment, withEnvironment } from "./environment.js";
import { resolveSecretLayers, staticSecretLayer } from "./secret-layers.js";
import { UsageLedger, usageLedgerOf } from "./usage/ledger.js";
import { secretScope } from "./runtime/secret-scope.js";
import type { NodeRunContext } from "./context.js";

let dir = "";

/** How many times each child step ran, across every compiled instance. */
const counts: Record<string, number> = {};
const bump = (key: string) => (counts[key] = (counts[key] ?? 0) + 1);

/** The slow child's first step blocks until a test releases it (or the run is aborted). */
let release: () => void = () => {};
let released = Promise.resolve();
function arm(): void {
  released = new Promise<void>((resolve) => (release = resolve));
}

beforeAll(async () => {
  registerFunction("spawnWork", (input) => {
    bump("work");
    return `draft:${(input as { topic?: string }).topic ?? ""}`;
  });
  registerFunction("spawnFinish", (input) => {
    bump("finish");
    return `review of ${(input as { draft?: string }).draft ?? ""}`;
  });
  registerFunction("spawnSlow", async (_input, ctx) => {
    bump("slow");
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
      if (ctx.signal?.aborted) return onAbort();
      ctx.signal?.addEventListener("abort", onAbort, { once: true });
      void released.then(() => {
        ctx.signal?.removeEventListener("abort", onAbort);
        resolve();
      });
    });
    return "slow-done";
  });
  registerFunction("spawnAfter", () => {
    bump("after");
    return "after-done";
  });
  registerFunction("spawnBoom", () => {
    bump("boom");
    throw Object.assign(new Error("child exploded"), { retryable: false });
  });

  dir = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-spawn-"));
  const graph = (
    name: string,
    channels: Record<string, unknown>,
    nodes: unknown[],
    order: string[],
  ) => ({
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name },
    state: { channels },
    nodes,
    edges: [
      { from: "START", to: order[0] },
      ...order.slice(1).map((to, i) => ({ from: order[i], to })),
      { from: order[order.length - 1], to: "END" },
    ],
  });
  // work → human gate → finish
  await fs.writeFile(
    path.join(dir, "gated.graph.yaml"),
    yaml.stringify(
      graph(
        "gated-child",
        {
          topic: { type: "string" },
          draft: { type: "string" },
          approval: { type: "object" },
          review: { type: "string" },
        },
        [
          {
            id: "work",
            type: "function",
            input: { topic: "{{ state.topic }}" },
            with: { fn: "spawnWork", output: { to: "draft" } },
          },
          {
            id: "approve",
            type: "hitl",
            with: { mode: "approve", message: "Approve the draft?", output: { to: "approval" } },
          },
          {
            id: "finish",
            type: "function",
            input: { draft: "{{ state.draft }}" },
            with: { fn: "spawnFinish", output: { to: "review" } },
          },
        ],
        ["work", "approve", "finish"],
      ),
    ),
  );
  // work → finish (no gate)
  await fs.writeFile(
    path.join(dir, "plain.graph.yaml"),
    yaml.stringify(
      graph(
        "plain-child",
        { topic: { type: "string" }, draft: { type: "string" }, review: { type: "string" } },
        [
          {
            id: "work",
            type: "function",
            input: { topic: "{{ state.topic }}" },
            with: { fn: "spawnWork", output: { to: "draft" } },
          },
          {
            id: "finish",
            type: "function",
            input: { draft: "{{ state.draft }}" },
            with: { fn: "spawnFinish", output: { to: "review" } },
          },
        ],
        ["work", "finish"],
      ),
    ),
  );
  // slow (blocks until released) → after
  await fs.writeFile(
    path.join(dir, "slow.graph.yaml"),
    yaml.stringify(
      graph(
        "slow-child",
        { topic: { type: "string" }, slowOut: { type: "string" }, review: { type: "string" } },
        [
          { id: "slow", type: "function", with: { fn: "spawnSlow", output: { to: "slowOut" } } },
          { id: "after", type: "function", with: { fn: "spawnAfter", output: { to: "review" } } },
        ],
        ["slow", "after"],
      ),
    ),
  );
  await fs.writeFile(
    path.join(dir, "boom.graph.yaml"),
    yaml.stringify(
      graph(
        "boom-child",
        { topic: { type: "string" }, review: { type: "string" } },
        [{ id: "boom", type: "function", with: { fn: "spawnBoom" } }],
        ["boom"],
      ),
    ),
  );
});

afterAll(async () => {
  release();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  for (const key of Object.keys(counts)) delete counts[key];
  arm();
});

/** START → spawn → [parent gate] → join → END, writing the child's review into an append channel. */
function parentSpec(
  child: string,
  opts: { gate?: boolean; awaitWith?: Record<string, unknown> } = {},
): GraphSpec {
  const gate = opts.gate ?? true;
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "spawn-parent" },
    state: {
      channels: {
        topic: { type: "string", default: "pricing" },
        handle: { type: "object" },
        reviews: { type: "array", reducer: "append" },
        go: { type: "object" },
        joined: { type: "object" },
        laps: { type: "number", default: 0 },
      },
    },
    nodes: [
      {
        id: "review",
        type: "spawn",
        uses: `./${child}.graph.yaml`,
        with: { stateMap: { in: { topic: "topic" } }, output: { to: "handle" } },
      },
      ...(gate
        ? [
            {
              id: "parentGate",
              type: "hitl",
              with: { mode: "approve", message: "Parent gate", output: { to: "go" } },
            },
          ]
        : []),
      {
        id: "join",
        type: "await",
        with: {
          spawn: "review",
          output: { map: { reviews: "{{ [result.review] }}" } },
          ...opts.awaitWith,
        },
      },
    ],
    edges: [
      { from: "START", to: "review" },
      ...(gate
        ? [
            { from: "review", to: "parentGate" },
            { from: "parentGate", to: "join" },
          ]
        : [{ from: "review", to: "join" }]),
      { from: "join", to: "END" },
    ],
  } as unknown as GraphSpec;
}

function childSpecPath(child: string): string {
  return path.join(dir, `${child}.graph.yaml`);
}

async function loadChild(child: string): Promise<GraphSpec> {
  return yaml.parse(await fs.readFile(childSpecPath(child), "utf8")) as GraphSpec;
}

async function untilSettled(saver: object, threadId: string): Promise<void> {
  const run = backgroundRun(saver, threadId);
  if (run) await run.settled;
}

describe("spawn / await", () => {
  it("lets the parent continue past spawn while the child is still running, then joins its result", async () => {
    const saver = new MemorySaver();
    const parent = await compileGraph(parentSpec("slow"), { cwd: dir, checkpointer: saver });
    const first = await parent.run({ threadId: "p-running", onInterrupt: "fail" });

    // The parent reached its own gate; the child is still inside its first step.
    expect(first.status).toBe("interrupted");
    expect(first.interrupts?.[0]?.reason).toContain("Parent gate");
    const handle = first.state["handle"] as {
      childThreadId: string;
      status: string;
      spawn: string;
    };
    expect(handle).toMatchObject({
      childThreadId: "p-running/review/1",
      status: "started",
      spawn: "review",
    });
    expect(backgroundRun(saver, handle.childThreadId)).toBeDefined();
    expect(counts["after"]).toBeUndefined();

    // Resuming the parent reaches the join, which waits for the child.
    const resumed = parent.resume({
      threadId: "p-running",
      resume: { approved: true },
      onInterrupt: "fail",
    });
    release();
    const done = await resumed;
    expect(done.status).toBe("completed");
    expect(done.state["reviews"]).toEqual(["after-done"]);
    expect(counts).toEqual({ slow: 1, after: 1 });
  });

  it("checkpoints the child into the parent's checkpointer under its own thread", async () => {
    const saver = new MemorySaver();
    const parent = await compileGraph(parentSpec("plain"), { cwd: dir, checkpointer: saver });
    const first = await parent.run({ threadId: "p-owner", onInterrupt: "fail" });
    const childThreadId = (first.state["handle"] as { childThreadId: string }).childThreadId;
    await untilSettled(saver, childThreadId);
    expect(await saver.getTuple({ configurable: { thread_id: childThreadId } })).toBeDefined();
    const child = await compileGraph(await loadChild("plain"), { cwd: dir, checkpointer: saver });
    const snap = await child.getState(childThreadId);
    expect(snap?.values["review"]).toBe("review of draft:pricing");
    expect(snap?.next).toEqual([]);
  });

  it("surfaces a child waiting on a human gate as a parent interrupt, and joins once the child gate is answered", async () => {
    const saver = new MemorySaver();
    const parent = await compileGraph(parentSpec("gated", { gate: false }), {
      cwd: dir,
      checkpointer: saver,
    });
    const first = await parent.run({ threadId: "p-gated", onInterrupt: "fail" });
    expect(first.status).toBe("interrupted");
    const waiting = first.interrupts?.[0];
    expect(waiting?.kind).toBe("custom");
    const data = (
      waiting?.payload as {
        data?: { childThreadId?: string; interrupts?: Array<{ reason?: string }> };
      }
    ).data;
    expect(data?.childThreadId).toBe("p-gated/review/1");
    expect(data?.interrupts?.[0]?.reason).toContain("Approve the draft?");

    // A resume of the parent while the child still waits re-raises the wait.
    const again = await parent.resume({ threadId: "p-gated", resume: true, onInterrupt: "fail" });
    expect(again.status).toBe("interrupted");
    expect(again.interrupts?.[0]?.kind).toBe("custom");

    // The child gate is a normal gate on the child's own thread.
    const child = await compileGraph(await loadChild("gated"), { cwd: dir, checkpointer: saver });
    const childDone = await child.resume({
      threadId: "p-gated/review/1",
      resume: { approved: true },
      onInterrupt: "fail",
    });
    expect(childDone.status).toBe("completed");

    const done = await parent.resume({ threadId: "p-gated", resume: true, onInterrupt: "fail" });
    expect(done.status).toBe("completed");
    expect(done.state["reviews"]).toEqual(["review of draft:pricing"]);
    expect(counts).toEqual({ work: 1, finish: 1 });
  });

  it("attaches instead of starting a second child when spawn runs again after a crash (new compiled instance, same checkpointer)", async () => {
    // The spawn starts its child, then the parent process "dies" before the spawn's result is
    // durable: from the spawn's writes on, nothing more of the parent thread reaches storage.
    class CrashOnceSaver extends MemorySaver {
      frozen = false;
      private parentThread(config: { configurable?: Record<string, unknown> }): boolean {
        return config.configurable?.["thread_id"] === "p-crash";
      }
      override async putWrites(...args: Parameters<MemorySaver["putWrites"]>): Promise<void> {
        if (this.parentThread(args[0]) && args[1].some(([channel]) => channel === "handle"))
          this.frozen = true;
        if (this.frozen && this.parentThread(args[0])) return;
        return super.putWrites(...args);
      }
      override async put(...args: Parameters<MemorySaver["put"]>): ReturnType<MemorySaver["put"]> {
        if (this.frozen && this.parentThread(args[0])) return args[0];
        return super.put(...args);
      }
    }
    const saver = new CrashOnceSaver();
    const before = await compileGraph(parentSpec("gated", { gate: false }), {
      cwd: dir,
      checkpointer: saver,
    });
    await before.run({ threadId: "p-crash", onInterrupt: "fail" });
    saver.frozen = false;
    await untilSettled(saver, "p-crash/review/1");
    expect(counts).toEqual({ work: 1 });

    // "Restart": a new compiled parent on the same checkpointer continues the thread. The spawn
    // runs again, finds the child's checkpoint and attaches.
    const after = await compileGraph(parentSpec("gated", { gate: false }), {
      cwd: dir,
      checkpointer: saver,
    });
    const second = await after.continueRun({ threadId: "p-crash", onInterrupt: "fail" });
    expect(second.status).toBe("interrupted");
    expect((second.state["handle"] as { status: string }).status).toBe("attached");
    expect(counts).toEqual({ work: 1 });

    const child = await compileGraph(await loadChild("gated"), { cwd: dir, checkpointer: saver });
    await child.resume({
      threadId: "p-crash/review/1",
      resume: { approved: true },
      onInterrupt: "fail",
    });
    const done = await after.resume({ threadId: "p-crash", resume: true, onInterrupt: "fail" });
    expect(done.status).toBe("completed");
    expect(done.state["reviews"]).toEqual(["review of draft:pricing"]);
    expect(counts).toEqual({ work: 1, finish: 1 });
  });

  it("continues a child whose invocation died, from its checkpoint, when the join attaches", async () => {
    const saver = new MemorySaver();
    const parent = await compileGraph(parentSpec("slow"), { cwd: dir, checkpointer: saver });
    const first = await parent.run({ threadId: "p-orphan", onInterrupt: "fail" });
    const childThreadId = (first.state["handle"] as { childThreadId: string }).childThreadId;
    // The child's invocation stops mid-step, as if its process had died.
    expect(cancelBackgroundRun(saver, childThreadId)).toBe(true);
    await untilSettled(saver, childThreadId);
    expect(backgroundRun(saver, childThreadId)).toBeUndefined();

    release();
    const restarted = await compileGraph(parentSpec("slow"), { cwd: dir, checkpointer: saver });
    const done = await restarted.resume({
      threadId: "p-orphan",
      resume: { approved: true },
      onInterrupt: "fail",
    });
    expect(done.status).toBe("completed");
    expect(done.state["reviews"]).toEqual(["after-done"]);
    // The stopped step ran again; the child was never started a second time from scratch.
    expect(counts).toEqual({ slow: 2, after: 1 });
  });

  it("applies the child's result exactly once when the join's superstep is resumed", async () => {
    const saver = new MemorySaver();
    // The join and a parent gate run in the same superstep: the gate interrupts, the join completes.
    const spec = parentSpec("plain", { gate: false });
    (spec.nodes as unknown[]).push({
      id: "sideGate",
      type: "hitl",
      with: { mode: "approve", message: "Side gate", output: { to: "go" } },
    });
    spec.edges = [
      { from: "START", to: "review" },
      { from: "review", to: "sync" },
      { from: "sync", to: ["join", "sideGate"] },
      { from: "join", to: "END" },
      { from: "sideGate", to: "END" },
    ] as GraphSpec["edges"];
    // `sync` waits for the child to finish so the join returns in the same superstep as the gate.
    registerFunction("spawnSync", async () => {
      const live = backgroundRun(saver, "p-once/review/1");
      if (live) await live.settled;
      return null;
    });
    (spec.nodes as unknown[]).push({
      id: "sync",
      type: "function",
      with: { fn: "spawnSync", output: "none" },
    });

    const parent = await compileGraph(spec, { cwd: dir, checkpointer: saver });
    const first = await parent.run({ threadId: "p-once", onInterrupt: "fail" });
    expect(first.status).toBe("interrupted");
    expect(first.interrupts?.[0]?.reason).toContain("Side gate");

    const done = await parent.resume({
      threadId: "p-once",
      resume: { approved: true },
      onInterrupt: "fail",
    });
    expect(done.status).toBe("completed");
    expect(done.state["reviews"]).toEqual(["review of draft:pricing"]);
  });

  it("does not apply the result again when a loop re-enters the join", async () => {
    const saver = new MemorySaver();
    const spec = parentSpec("plain", { gate: false });
    let laps = 0;
    registerFunction("spawnLap", () => ++laps);
    (spec.nodes as unknown[]).push({
      id: "lap",
      type: "function",
      with: { fn: "spawnLap", output: { to: "laps" } },
    });
    spec.edges = [
      { from: "START", to: "review" },
      { from: "review", to: "join" },
      { from: "join", to: "lap" },
      {
        from: "lap",
        branch: [
          { when: "state.laps < 3", to: "join" },
          { default: true, to: "END" },
        ],
      },
    ] as GraphSpec["edges"];
    const parent = await compileGraph(spec, { cwd: dir, checkpointer: saver });
    const done = await parent.run({ threadId: "p-loop", onInterrupt: "fail" });
    expect(done.status).toBe("completed");
    expect(laps).toBe(3);
    expect(done.state["reviews"]).toEqual(["review of draft:pricing"]);
  });

  it("cancels the child with await cancel: true, and the child's later steps never run", async () => {
    const saver = new MemorySaver();
    const parent = await compileGraph(
      parentSpec("slow", { gate: false, awaitWith: { cancel: true, output: { to: "joined" } } }),
      {
        cwd: dir,
        checkpointer: saver,
      },
    );
    const done = await parent.run({ threadId: "p-cancel", onInterrupt: "fail" });
    expect(done.status).toBe("completed");
    expect(done.state["joined"]).toEqual({ childThreadId: "p-cancel/review/1", cancelled: true });
    expect(backgroundRun(saver, "p-cancel/review/1")).toBeUndefined();
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(counts).toEqual({ slow: 1 });
  });

  it("fails the join when the host cancels the child it is waiting for", async () => {
    const saver = new MemorySaver();
    const parent = await compileGraph(parentSpec("slow", { gate: false }), {
      cwd: dir,
      checkpointer: saver,
    });
    const running = parent.run({ threadId: "p-host-cancel", onInterrupt: "fail" });
    // The cancel must land while the await is waiting on the child: a cancel before that
    // leaves an unfinished child, which the await continues (documented). Nothing observable
    // marks "await is waiting", so this waits for the child to exist and then gives the
    // await a short settle to reach it. The abort test below needs no settle.
    await until(() => backgroundRun(saver, "p-host-cancel/review/1") !== undefined);
    await new Promise((r) => setTimeout(r, 50));
    expect(cancelBackgroundRun(saver, "p-host-cancel/review/1")).toBe(true);
    const done = await running;
    expect(done.status).toBe("error");
    expect(done.error?.message).toContain("SPAWN_CHILD_CANCELLED");
    expect(counts["after"]).toBeUndefined();
  });

  it("cancels a live child when the parent run is aborted", async () => {
    const saver = new MemorySaver();
    const parent = await compileGraph(parentSpec("slow", { gate: false }), {
      cwd: dir,
      checkpointer: saver,
    });
    const ac = new AbortController();
    const running = parent.run({ threadId: "p-abort", signal: ac.signal, onInterrupt: "fail" });
    await until(() => backgroundRun(saver, "p-abort/review/1") !== undefined);
    const live = backgroundRun(saver, "p-abort/review/1");
    expect(live).toBeDefined();
    ac.abort();
    const done: RunResult = await running;
    expect(done.status).toBe("aborted");
    expect((await live!.settled).status).toBe("aborted");
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(counts["after"]).toBeUndefined();
  });

  it("fails the join with SPAWN_CHILD_FAILED when the child errors", async () => {
    const saver = new MemorySaver();
    const parent = await compileGraph(parentSpec("boom", { gate: false }), {
      cwd: dir,
      checkpointer: saver,
    });
    const done = await parent.run({ threadId: "p-boom", onInterrupt: "fail" });
    expect(done.status).toBe("error");
    expect(done.error?.message).toContain("SPAWN_CHILD_FAILED");
    expect(done.error?.message).toContain("child exploded");
  });
});

describe("spawn / await: the host environment", () => {
  const KEY = "FG_SPAWN_ENV_KEY";
  const SECRET = "FG_SPAWN_PARENT_ONLY_SECRET";
  const SECRET_VALUE = "parent-only-secret-value-123456";
  // A host-layered secret whose name does not look like one: only the host's marking classifies it.
  const PLAIN = "FG_SPAWN_LAYERED_PLAIN";
  const PLAIN_VALUE = "layered-plain-value-654321";
  const thrown: string[] = [];

  beforeAll(async () => {
    registerFunction("spawnEnvRead", (input) => (input as { v?: string }).v ?? currentEnvironment()[KEY] ?? "unset");
    // What a {{ secret.X }} template reads through, at run time.
    registerFunction("spawnSecretRead", (_input, ctx) => {
      try {
        return secretScope(ctx as NodeRunContext)[SECRET];
      } catch (err) {
        thrown.push(String((err as { code?: unknown }).code));
        throw err;
      }
    });
    const child = (name: string, node: Record<string, unknown>, secrets?: string[]) =>
      fs.writeFile(
        path.join(dir, `${name}.graph.yaml`),
        yaml.stringify({
          apiVersion: "flowgraph/v1",
          kind: "Graph",
          metadata: { name },
          ...(secrets ? { secrets } : {}),
          state: { channels: { topic: { type: "string" }, review: { type: "string" } } },
          nodes: [{ id: "read", ...node }],
          edges: [
            { from: "START", to: "read" },
            { from: "read", to: "END" },
          ],
        }),
      );
    await child("env-child", { type: "function", with: { fn: "spawnEnvRead", output: { to: "review" } } });
    // Reads a secret the child does not declare: a {{ secret.X }} still needs the child's own declaration.
    await child("undeclared-child", {
      type: "function",
      input: { v: `{{ secret.${SECRET} }}` },
      with: { fn: "spawnEnvRead", output: { to: "review" } },
    });
    await child("undeclared-runtime-child", { type: "function", with: { fn: "spawnSecretRead", output: { to: "review" } } });
    // Inherits the parent's host-layered secrets by name: declared in the child's own secrets:,
    // and (the -undeclared variants) not declared.
    const inheritNode = (name: string) => ({
      type: "shell",
      with: {
        command: process.execPath,
        args: ["-e", `process.stdout.write("got:" + (process.env.${name} ?? "none"))`],
        inheritEnv: [name],
        output: { map: { review: "{{ result.stdout }}" } },
      },
    });
    await child("inherit-child", inheritNode(SECRET), [SECRET]);
    await child("inherit-plain-child", inheritNode(PLAIN), [PLAIN]);
    await child("inherit-undeclared-child", inheritNode(SECRET));
    await child("inherit-plain-undeclared-child", inheritNode(PLAIN));
  });

  /** The parent declares the secret; the host resolves it through layers into the run's environment. */
  async function runWithHostSecret(child: string, threadId: string, sink?: (ev: unknown) => void, topic?: string): Promise<RunResult> {
    const spec = { ...parentSpec(child, { gate: false }), secrets: [{ name: SECRET }, { name: PLAIN }] } as unknown as GraphSpec;
    const resolved = await resolveSecretLayers(
      [
        { name: SECRET, required: true, org: SECRET },
        { name: PLAIN, required: true, org: PLAIN },
      ],
      [staticSecretLayer("user", { [SECRET]: SECRET_VALUE, [PLAIN]: PLAIN_VALUE })],
    );
    return withEnvironment(resolved.values, async () => {
      const parent = await compileGraph(spec, { cwd: dir, checkpointer: new MemorySaver(), ...(sink ? { sinks: [sink] } : {}) });
      return parent.run({ threadId, onInterrupt: "fail", ...(topic ? { input: { topic } } : {}) });
    });
  }

  it("runs the child in the parent's withEnvironment, without touching process.env", async () => {
    expect(process.env[KEY]).toBeUndefined();
    const done = await withEnvironment({ [KEY]: "from-parent" }, async () => {
      const parent = await compileGraph(parentSpec("env-child", { gate: false }), { cwd: dir, checkpointer: new MemorySaver() });
      return parent.run({ threadId: "p-env", onInterrupt: "fail" });
    });
    expect(done.status).toBe("completed");
    expect(done.state["reviews"]).toEqual(["from-parent"]);
    expect(process.env[KEY]).toBeUndefined();
  });

  it("still refuses an undeclared {{ secret.X }} in the child with SECRET_UNDECLARED", async () => {
    // A literal reference fails the child's compile-time declaration check.
    const literal = await runWithHostSecret("undeclared-child", "p-undeclared");
    expect(literal.status).toBe("error");
    expect(literal.error?.message).toContain(`reads secret "${SECRET}", which the graph does not declare`);
    expect(JSON.stringify(literal)).not.toContain(SECRET_VALUE);
    // A read at run time goes through the child's own secret scope, which throws SECRET_UNDECLARED
    // although the value is in the environment the child inherited.
    thrown.length = 0;
    const runtime = await runWithHostSecret("undeclared-runtime-child", "p-undeclared-rt");
    expect(runtime.status).toBe("error");
    expect(runtime.error?.message).toContain("SPAWN_CHILD_FAILED");
    expect(runtime.error?.message).toContain(`reads secret "${SECRET}", which the graph does not declare`);
    expect(thrown.length).toBeGreaterThan(0);
    expect(new Set(thrown)).toEqual(new Set(["SECRET_UNDECLARED"]));
    expect(JSON.stringify(runtime)).not.toContain(SECRET_VALUE);
  });

  it("starts the child with no usage ledger: the parent's is not carried over", async () => {
    const open = UsageLedger.open.bind(UsageLedger);
    const atStart = new Map<string, { ledger: unknown; env: unknown }>();
    const spy = vi.spyOn(UsageLedger, "open").mockImplementation(async (saver, threadId, ...rest) => {
      atStart.set(threadId, { ledger: usageLedgerOf(), env: currentEnvironment()[KEY] });
      return open(saver, threadId, ...rest);
    });
    try {
      const done = await withEnvironment({ [KEY]: "from-parent" }, async () => {
        const parent = await compileGraph(parentSpec("env-child", { gate: false }), { cwd: dir, checkpointer: new MemorySaver() });
        return parent.run({ threadId: "p-ledger", onInterrupt: "fail" });
      });
      expect(done.status).toBe("completed");
    } finally {
      spy.mockRestore();
    }
    const child = atStart.get("p-ledger/review/1");
    expect(child).toBeDefined();
    expect(child!.ledger).toBeUndefined();
    expect(child!.env).toBe("from-parent");
  });

  it.each([
    ["a credential-looking name", "inherit-child", SECRET_VALUE],
    ["a host-layered name", "inherit-plain-child", PLAIN_VALUE],
  ])("redacts %s the child declares and inherits by name, in state and events", async (_label, child, value) => {
    const events: unknown[] = [];
    const done = await runWithHostSecret(child, `p-${child}`, (ev) => events.push(ev));
    expect(done.status).toBe("completed");
    // The child did receive the value ...
    expect(done.state["reviews"]).toEqual(["got:[REDACTED]"]);
    // ... but it never appears in the parent's state or events.
    expect(JSON.stringify(done.state)).not.toContain(value);
    expect(JSON.stringify(events)).not.toContain(value);
  });

  it.each([
    ["a credential-looking name", "inherit-undeclared-child", SECRET],
    ["a host-layered name", "inherit-plain-undeclared-child", PLAIN],
  ])("refuses %s the child inherits without declaring it, with SECRET_UNDECLARED", async (_label, child, name) => {
    const events: unknown[] = [];
    const done = await runWithHostSecret(child, `p-${child}`, (ev) => events.push(ev));
    // A credential-looking name fails the child's load-time check; a host-layered one, the shell node.
    expect(done.status).toBe("error");
    expect(done.error?.message).toContain(`reads secret "${name}", which the graph does not declare`);
    expect(JSON.stringify(done)).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(done)).not.toContain(PLAIN_VALUE);
    expect(JSON.stringify(events)).not.toContain(PLAIN_VALUE);
  });
});

describe("spawn / await validation", () => {
  it("rejects an await that names an unknown or non-spawn node", async () => {
    const spec = parentSpec("plain", { gate: false });
    const join = (spec.nodes as Array<{ id: string; with: Record<string, unknown> }>).find(
      (n) => n.id === "join",
    )!;
    join.with["spawn"] = "nope";
    expect(spawnAwaitDiagnostics(spec).map((d) => d.code)).toContain("AWAIT_UNKNOWN_SPAWN");
    await expect(compileGraph(spec, { cwd: dir, checkpointer: new MemorySaver() })).rejects.toThrow(
      /AWAIT_UNKNOWN_SPAWN|not a node in this graph/,
    );

    join.with["spawn"] = "join";
    expect(
      spawnAwaitDiagnostics(spec).find((d) => d.code === "AWAIT_UNKNOWN_SPAWN")?.message,
    ).toContain("not a spawn node");
  });

  it("flags a spawn without uses, a spawn nobody awaits, and placement on either node", () => {
    const spec = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "lint" },
      nodes: [
        { id: "a", type: "spawn", runsOn: ["gpu"] },
        { id: "b", type: "await", with: { spawn: "a" }, runsOn: ["gpu"] },
        { id: "c", type: "spawn", uses: "./x.graph.yaml" },
      ],
      edges: [],
    } as unknown as GraphSpec;
    const codes = spawnAwaitDiagnostics(spec).map((d) => `${d.code}:${d.path}`);
    expect(codes).toEqual(
      expect.arrayContaining([
        "SPAWN_PLACEMENT_UNSUPPORTED:nodes.a.runsOn",
        "SPAWN_PLACEMENT_UNSUPPORTED:nodes.b.runsOn",
        "SPAWN_REF_MISSING:nodes.a",
        "SPAWN_NOT_AWAITED:nodes.c",
      ]),
    );
  });

  it("checks spawn and await inside an inline subgraph and a map body", () => {
    const spec = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "nested-lint" },
      nodes: [
        {
          id: "inner",
          type: "subgraph",
          spec: {
            apiVersion: "flowgraph/v1",
            kind: "Graph",
            metadata: { name: "inner" },
            nodes: [
              { id: "s", type: "spawn" },
              { id: "w", type: "await", with: { spawn: "missing" } },
            ],
            edges: [],
          },
        },
        {
          id: "each",
          type: "map",
          with: { over: "{{ state.items }}", node: { type: "spawn", uses: "./x.graph.yaml", runsOn: ["gpu"] } },
        },
      ],
      edges: [],
    } as unknown as GraphSpec;
    const codes = spawnAwaitDiagnostics(spec).map((d) => `${d.code}:${d.path}`);
    expect(codes).toEqual(
      expect.arrayContaining([
        "SPAWN_REF_MISSING:nodes.inner.spec.nodes.s",
        "AWAIT_UNKNOWN_SPAWN:nodes.inner.spec.nodes.w.with.spawn",
        "SPAWN_PLACEMENT_UNSUPPORTED:nodes.each.with.node.runsOn",
      ]),
    );
  });

  it("refuses to spawn without a checkpointer", async () => {
    const parent = await compileGraph(parentSpec("plain", { gate: false }), {
      cwd: dir,
      checkpointer: "none",
    });
    const done = await parent.run({ threadId: "p-none", onInterrupt: "fail" });
    expect(done.status).toBe("error");
    expect(done.error?.message).toContain("SPAWN_NEEDS_CHECKPOINTER");
  });
});

/** Wait for a condition without depending on a fixed delay. */
async function until(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}
