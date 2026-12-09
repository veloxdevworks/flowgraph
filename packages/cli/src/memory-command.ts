import { Command } from "commander";
import { dirname, resolve } from "node:path";
import {
  createScopedMemory,
  defaultMemoryPolicy,
  loadGraph,
  memoryPolicyFromConfig,
  tupleForScope,
  undoConsolidation,
  type MemoryScopeName,
  type UndoConsolidationResult,
  type MemoryBackend,
  type MemoryIdentity,
  type MemoryLimits,
  type RuntimeMemoryConfig,
} from "@flowgraph/core";
import { checkpointerOption } from "./interrupts.js";
import { loadDotenvFromCwd } from "./env.js";

export interface MigrateUserResult {
  graph: string;
  user: string;
  moved: string[];
  /** Keys graph scope already holds (left in user scope unless --overwrite). */
  skipped: string[];
  dryRun: boolean;
}

/**
 * Move this user's user-scope items of one graph into its graph scope.
 * A key graph scope already holds is skipped unless `overwrite`. Each item is
 * written to graph scope before it is deleted from user scope, so a failure
 * part way leaves a copy, never a loss.
 */
export async function migrateUserMemory(
  backend: MemoryBackend,
  identity: MemoryIdentity,
  graph: string,
  limits: MemoryLimits,
  opts: { overwrite?: boolean; dryRun?: boolean } = {},
): Promise<MigrateUserResult> {
  if (!identity.user) throw new Error("No user identity: set FLOWGRAPH_USER (or git config user.email) to the user whose items to move");
  const binding = { org: identity.org, project: identity.project, graph, user: identity.user };
  const from = tupleForScope(binding, "user");
  const to = tupleForScope(binding, "graph");
  const rows = await backend.list(from, { limit: 100_000 });
  const moved: string[] = [];
  const skipped: string[] = [];
  for (const row of rows) {
    if (!opts.overwrite && (await backend.get(to, row.key))) {
      skipped.push(row.key);
      continue;
    }
    moved.push(row.key);
    if (opts.dryRun) continue;
    await backend.write({
      kind: "put",
      tuple: to,
      key: row.key,
      value: row.value,
      ...(Object.keys(row.attrs).length > 0 ? { attrs: row.attrs } : {}),
      limits,
      writtenBy: row.writtenBy ?? identity.user,
    });
    await backend.write({ kind: "delete", tuple: from, key: row.key, limits, writtenBy: identity.user });
  }
  return { graph, user: identity.user, moved, skipped, dryRun: !!opts.dryRun };
}

/**
 * Undo a consolidation of one flow's memory while its originals are in their
 * grace period: the originals come back and the summary is removed.
 */
export async function unconsolidateMemory(
  backend: MemoryBackend,
  identity: MemoryIdentity,
  graph: string,
  summaryKey: string,
  opts: { scope?: MemoryScopeName; agent?: string; allowOrg?: boolean } = {},
): Promise<UndoConsolidationResult & { key: string; scope: MemoryScopeName }> {
  const scope = opts.scope ?? "graph";
  const binding = { org: identity.org, project: identity.project, graph, user: "", ...(opts.agent ? { agent: opts.agent } : {}) };
  const memory = createScopedMemory(backend, binding, defaultMemoryPolicy(), {});
  const r = await undoConsolidation(memory, scope, summaryKey, { allowOrg: opts.allowOrg });
  return { key: summaryKey, scope, ...r };
}

/** The graph's durable memory backend and identity, as `flowgraph run` would open them. */
async function openGraphMemory(graph: string) {
  loadDotenvFromCwd(process.cwd());
  const loaded = await loadGraph(graph);
  if (!loaded.spec) throw new Error(loaded.diagnostics.map((d) => d.message).join("; "));
  const spec = loaded.spec;
  if (!spec.runtime?.memory) throw new Error(`${graph} has no runtime.memory block, so it has no long-term memory to change`);
  const option = await checkpointerOption(spec, { cwd: dirname(resolve(graph)), onNotice: (m) => console.error(m) });
  const mem = option.memory;
  const host = mem && typeof mem === "object" && "backend" in mem ? (mem as { backend: MemoryBackend; identity?: MemoryIdentity }) : undefined;
  if (!host?.identity) throw new Error("This graph does not keep memory in a checkpoint database (runtime.memory.backend: checkpoint with sqlite or postgres)");
  const close = async () => {
    const saver = option.checkpointer as unknown as { end?: () => Promise<void>; db?: { close(): void } } | undefined;
    if (saver?.end) await saver.end().catch(() => {});
    else await host.backend.close?.();
  };
  return { spec, backend: host.backend, identity: host.identity, close };
}

export function buildMemoryCommand(): Command {
  const command = new Command("memory").description("Maintain long-term memory (runtime.memory)");
  command
    .command("migrate-user <graph>")
    .description("Move your user-scope memory for this graph into its graph scope (user scope is deprecated)")
    .option("--overwrite", "Replace graph-scope items that have the same key")
    .option("--dry-run", "List what would move without changing anything")
    .action(async (graph: string, opts: { overwrite?: boolean; dryRun?: boolean }) => {
      const host = await openGraphMemory(graph);
      const policy = memoryPolicyFromConfig(host.spec.runtime!.memory as RuntimeMemoryConfig);
      try {
        const result = await migrateUserMemory(host.backend, host.identity, host.spec.metadata.name, policy.limits, opts);
        console.log(JSON.stringify(result));
      } finally {
        await host.close();
      }
    });
  command
    .command("unconsolidate <graph>")
    .description("Undo a memory consolidation of this graph's memory within its grace period (default 7 days)")
    .requiredOption("--key <summaryKey>", "The summary key the consolidation wrote")
    .option("--scope <scope>", "graph, agent, project or org", "graph")
    .option("--flow <name>", "Another flow in this project whose memory was consolidated (default: this graph)")
    .option("--agent <name>", "Agent definition name, for --scope agent")
    .option("--allow-org", "Allow undoing an org-scope consolidation")
    .action(async (graph: string, opts: { key: string; scope: string; flow?: string; agent?: string; allowOrg?: boolean }) => {
      const host = await openGraphMemory(graph);
      try {
        const result = await unconsolidateMemory(host.backend, host.identity, opts.flow ?? host.spec.metadata.name, opts.key, {
          scope: opts.scope as MemoryScopeName,
          ...(opts.agent ? { agent: opts.agent } : {}),
          ...(opts.allowOrg ? { allowOrg: true } : {}),
        });
        console.log(JSON.stringify(result));
      } finally {
        await host.close();
      }
    });
  return command;
}
