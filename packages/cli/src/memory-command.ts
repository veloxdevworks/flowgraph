import { Command } from "commander";
import { dirname, resolve } from "node:path";
import {
  loadGraph,
  memoryPolicyFromConfig,
  tupleForScope,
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

export function buildMemoryCommand(): Command {
  const command = new Command("memory").description("Maintain long-term memory (runtime.memory)");
  command
    .command("migrate-user <graph>")
    .description("Move your user-scope memory for this graph into its graph scope (user scope is deprecated)")
    .option("--overwrite", "Replace graph-scope items that have the same key")
    .option("--dry-run", "List what would move without changing anything")
    .action(async (graph: string, opts: { overwrite?: boolean; dryRun?: boolean }) => {
      loadDotenvFromCwd(process.cwd());
      const loaded = await loadGraph(graph);
      if (!loaded.spec) throw new Error(loaded.diagnostics.map((d) => d.message).join("; "));
      const spec = loaded.spec;
      if (!spec.runtime?.memory) throw new Error(`${graph} has no runtime.memory block, so it has no long-term memory to move`);
      const option = await checkpointerOption(spec, { cwd: dirname(resolve(graph)), onNotice: (m) => console.error(m) });
      const mem = option.memory;
      const host = mem && typeof mem === "object" && "backend" in mem ? (mem as { backend: MemoryBackend; identity?: MemoryIdentity }) : undefined;
      if (!host?.identity) throw new Error("This graph does not keep memory in a checkpoint database (runtime.memory.backend: checkpoint with sqlite or postgres)");
      const policy = memoryPolicyFromConfig(spec.runtime.memory as RuntimeMemoryConfig);
      try {
        const result = await migrateUserMemory(host.backend, host.identity, spec.metadata.name, policy.limits, opts);
        console.log(JSON.stringify(result));
      } finally {
        const saver = option.checkpointer as unknown as { end?: () => Promise<void>; db?: { close(): void } } | undefined;
        if (saver?.end) await saver.end().catch(() => {});
        else await host.backend.close?.();
      }
    });
  return command;
}
