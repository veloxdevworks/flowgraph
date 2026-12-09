/**
 * Built-in node type: `memory`
 *
 * Reads or writes memory through `ctx.memory`: run memory (`scope: run`,
 * always available) and long-term scopes (need `runtime.memory`). Long-term
 * writes are replay-safe (op ids) and atomic per op. `promote` copies run
 * items into a long-term scope.
 */
import { z } from "zod";
import { MemoryWithSchema } from "@flowgraph/spec";
import { renderDeep } from "@flowgraph/expr";
import { defineNode, type CompiledNode, type BuildContext, type NodeResult } from "../registry.js";
import type { NodeRunContext } from "../context.js";
import { applyOutput } from "./output.js";
import { MemoryError } from "../memory/types.js";
import type { MemoryScopeName } from "../memory/types.js";
import { memoryOf, nodeMemory, runMemoryOf } from "../memory/run-memory.js";
import { MEMORY_RUNTIME, type MemoryRuntime } from "../memory/runtime.js";
import type { ScopedMemory } from "../memory/handle.js";
import { consolidateMemory, isConsolidated } from "../memory/consolidate.js";

const configSchema = MemoryWithSchema;
type Config = z.infer<typeof configSchema>;

function toNumber(v: unknown, what: string): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) throw new MemoryError("MEMORY_TYPE_MISMATCH", `${what} must be a number (got ${JSON.stringify(v)})`);
  return n;
}

/**
 * `flow:` / `agent:` on search and consolidate: a handle bound to another
 * flow's graph scope or an agent's scope (same org and project), for
 * maintenance graphs. Sandbox limits still apply.
 */
function targetMemory(ctx: NodeRunContext, nodeId: string, flow: string | undefined, agent: string | undefined): ScopedMemory {
  const runtime = (ctx as unknown as Record<symbol, unknown>)[MEMORY_RUNTIME] as MemoryRuntime | undefined;
  const run = runMemoryOf(ctx);
  if (!runtime?.exposeMemory || !run) {
    throw new MemoryError("MEMORY_NOT_CONFIGURED", `memory node "${nodeId}": flow and agent need runtime.memory`);
  }
  const lg = (ctx as { _lgConfig?: { configurable?: Record<string, unknown> } })._lgConfig;
  const handle = runtime.memoryForConfig(lg, nodeId, {
    runId: ctx.meta?.runId,
    threadId: ctx.meta?.threadId,
    onWrite: (w) => ctx.emit("memory.write", { nodeId, ...w }),
    ...(agent ? { agent } : {}),
    ...(flow ? { graph: flow } : {}),
  });
  return nodeMemory(handle, run, ctx);
}

export const memoryNode = defineNode<Config>({
  type: "memory",
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  configSchema: configSchema as any,
  capabilities: { hostAccess: false },

  build(_ctx: BuildContext, nodeSpec: Record<string, unknown>, config: Config): CompiledNode {
    const nodeId = String(nodeSpec["id"] ?? "memory");
    return {
      contract: {},
      capabilities: { hostAccess: false },

      async run(state: Record<string, unknown>, ctx: NodeRunContext): Promise<NodeResult> {
        const target = {
          state,
          input: (ctx as NodeRunContext & { _input?: Record<string, unknown> })._input ?? {},
          config: ctx.config,
          run: ctx.meta,
        };
        const flow = config.flow !== undefined ? String(renderDeep(config.flow as never, target) ?? "") : "";
        const agentName = config.agent !== undefined ? String(renderDeep(config.agent as never, target) ?? "") : "";
        const mem = flow || agentName ? targetMemory(ctx, nodeId, flow || undefined, agentName || undefined) : memoryOf(ctx);
        if (!mem) {
          throw new MemoryError("MEMORY_NOT_CONFIGURED", `memory node "${nodeId}" has no memory handle`);
        }
        const longTerm = mem.longTerm !== false;
        const scope = {
          state,
          input: (ctx as NodeRunContext & { _input?: Record<string, unknown> })._input ?? {},
          config: ctx.config,
          run: ctx.meta,
        };
        const r = <T>(v: T): unknown => (v === undefined ? undefined : renderDeep(v as never, scope));
        const renderedKey = config.key !== undefined ? r(config.key) : undefined;
        if (config.op !== "search" && config.op !== "promote" && (renderedKey === undefined || renderedKey === null || renderedKey === "")) {
          throw new MemoryError(
            "MEMORY_KEY_INVALID",
            `memory node "${nodeId}": op "${config.op}" needs a key` +
              (config.key !== undefined ? ` (${JSON.stringify(config.key)} rendered empty)` : ""),
          );
        }
        const key = renderedKey === undefined || renderedKey === null ? "" : String(renderedKey);
        const readScopes: MemoryScopeName[] | undefined = config.scopes ?? (config.scope ? [config.scope] : undefined);
        // User scope is deprecated: an unscoped write goes to graph (run without runtime.memory).
        const writeScope: MemoryScopeName = config.scope ?? (!longTerm ? "run" : "graph");
        const attrs = r(config.attrs) as Record<string, unknown> | undefined;
        const ifVersion = toNumber(r(config.ifVersion), "ifVersion");
        const writeOpts = {
          ...(attrs !== undefined ? { attrs } : {}),
          ...(config.ttl !== undefined ? { ttl: config.ttl } : {}),
          ...(ifVersion !== undefined ? { ifVersion } : {}),
        };

        let result: unknown;
        switch (config.op) {
          case "get": {
            const rec = await mem.get(key, { scopes: readScopes });
            if (!rec && config.required) {
              const searched = readScopes ?? (longTerm ? ["run", "user", "subject", "graph", "project", "org"] : ["run"]);
              throw new Error(`memory node "${nodeId}": key "${key}" not found in scopes ${searched.join(", ")}`);
            }
            result = rec ? { key: rec.key, value: rec.value, scope: rec.scope, version: rec.version, attrs: rec.attrs } : null;
            break;
          }
          case "search": {
            const items = await mem.search({
              scopes: readScopes,
              prefix: config.prefix !== undefined ? String(r(config.prefix)) : undefined,
              attrs,
              limit: config.limit,
            });
            // Items a consolidation replaced are on their way out.
            result = items.filter((i) => !isConsolidated(i)).map((i) => ({ key: i.key, value: i.value, scope: i.scope, version: i.version, attrs: i.attrs }));
            break;
          }
          case "put":
          case "patch":
          case "append":
          case "increment":
          case "delete": {
            let out;
            if (config.op === "put") out = await mem.put(writeScope, key, r(config.value), writeOpts);
            else if (config.op === "patch") out = await mem.patch(writeScope, key, r(config.value) as Record<string, unknown>, writeOpts);
            else if (config.op === "append") out = await mem.append(writeScope, key, r(config.value), { ...writeOpts, ...(config.max ? { max: config.max } : {}) });
            else if (config.op === "increment") {
              out = await mem.increment(writeScope, key, config.field ?? "count", toNumber(r(config.by), "by") ?? 1, writeOpts);
            } else out = await mem.delete(writeScope, key, ifVersion !== undefined ? { ifVersion } : undefined);
            result = { key, scope: writeScope, version: out.version, value: out.value };
            break;
          }
          case "promote": {
            const run = runMemoryOf(ctx);
            if (!run) throw new MemoryError("MEMORY_NOT_CONFIGURED", `memory node "${nodeId}": run memory is unavailable`);
            if (writeScope === "run") {
              throw new MemoryError("MEMORY_SCOPE_INVALID", `memory node "${nodeId}": promote needs a long-term target scope`);
            }
            const items = key
              ? [run.get(key)].filter((i) => i !== null)
              : run.list({ prefix: config.prefix !== undefined ? String(r(config.prefix) ?? "") : undefined });
            const promoted: Array<{ key: string; version: number }> = [];
            for (const item of items) {
              const out = await mem.put(writeScope, item.key, item.value, {
                ...writeOpts,
                attrs: { ...item.attrs, ...(attrs ?? {}) },
              });
              if (config.remove) await mem.delete("run", item.key);
              promoted.push({ key: item.key, version: out.version });
            }
            if (key && promoted.length === 0 && config.required) {
              throw new Error(`memory node "${nodeId}": run memory has no key "${key}" to promote`);
            }
            result = { scope: writeScope, promoted };
            break;
          }
          case "consolidate": {
            const from = r(config.from);
            if (from !== undefined && from !== null && !Array.isArray(from)) {
              throw new MemoryError("MEMORY_TYPE_MISMATCH", `memory node "${nodeId}": from must be a list of keys or items`);
            }
            const list = (from as unknown[] | undefined)?.map((f) =>
              typeof f === "string" ? f : { key: String((f as { key?: unknown }).key ?? ""), version: toNumber((f as { version?: unknown }).version, "from[].version") },
            );
            result = await consolidateMemory(mem, {
              scope: writeScope,
              prefix: String(r(config.prefix) ?? ""),
              summaryKey: key,
              summary: r(config.value),
              ...(attrs !== undefined ? { attrs } : {}),
              ...(config.grace !== undefined ? { grace: config.grace } : {}),
              ...(list ? { from: list } : {}),
              allowOrg: config.allowOrg === true,
            });
            break;
          }
        }

        ctx.emit("node.output", { result });
        return { update: applyOutput(config.output, result, { nodeId, scope }) };
      },
    };
  },
});
