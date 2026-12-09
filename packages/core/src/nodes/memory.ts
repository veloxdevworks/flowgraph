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
import { memoryOf, runMemoryOf } from "../memory/run-memory.js";

const configSchema = MemoryWithSchema;
type Config = z.infer<typeof configSchema>;

function toNumber(v: unknown, what: string): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) throw new MemoryError("MEMORY_TYPE_MISMATCH", `${what} must be a number (got ${JSON.stringify(v)})`);
  return n;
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
        const mem = memoryOf(ctx);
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
            result = items.map((i) => ({ key: i.key, value: i.value, scope: i.scope, version: i.version, attrs: i.attrs }));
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
        }

        ctx.emit("node.output", { result });
        return { update: applyOutput(config.output, result, { nodeId, scope }) };
      },
    };
  },
});
