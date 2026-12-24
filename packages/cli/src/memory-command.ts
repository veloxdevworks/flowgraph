import { Command } from "commander";
import { dirname, resolve } from "node:path";
import {
  createScopedMemory,
  defaultMemoryPolicy,
  hashToolFiles,
  listNodeNotes,
  loadGraph,
  memoryPolicyFromConfig,
  tupleForScope,
  resolveGraphWorkspace,
  undoConsolidation,
  walkNodes,
  type GraphSpec,
  type NodeNote,
  type ToolHashes,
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

export interface NodeNotesListing {
  node: string;
  key: string;
  notes: NodeNote[];
}

/**
 * Notes of every agent node with `with.memory.node`, checked against the files
 * under `workspace`. MCP tools are only known during a run, so notes about
 * them come back `unchecked`.
 */
export async function listFlowNotes(
  backend: MemoryBackend,
  identity: MemoryIdentity,
  spec: GraphSpec,
  workspace: string,
  opts: { flow?: string; key?: string } = {},
): Promise<NodeNotesListing[]> {
  const nodes: Array<{ id: string; key: string; tools: Record<string, string[]> }> = [];
  walkNodes(spec, (n) => {
    const node = n as { id?: unknown; type?: unknown; with?: { memory?: { node?: { key: string; tools?: Record<string, string[]> } } } };
    const cfg = node.type === "agent" ? node.with?.memory?.node : undefined;
    if (cfg && (opts.key === undefined || cfg.key === opts.key)) nodes.push({ id: String(node.id ?? "?"), key: cfg.key, tools: cfg.tools ?? {} });
  });
  return Promise.all(
    nodes.map(async ({ id, key, tools }) => {
      const at = { org: identity.org, project: identity.project, graph: opts.flow ?? spec.metadata.name, key };
      const declared: ToolHashes = {};
      for (const [tool, files] of Object.entries(tools)) declared[tool] = await hashToolFiles(workspace, files);
      return { node: id, key, notes: await listNodeNotes(backend, at, declared, { outsideRun: true }) };
    }),
  );
}

export function formatNodeNotes(listing: readonly NodeNotesListing[]): string {
  if (listing.length === 0) return "No agent node keeps notes (with.memory.node).";
  return listing
    .map(({ node, key, notes }) => {
      const lines = notes.map((n) => {
        const status = n.status === "outdated" ? `outdated: ${n.reasons.join("; ")}` : n.status;
        const about = n.about.length > 0 ? n.about.join(", ") : "no tool";
        const by = n.writtenBy ? ` by ${n.writtenBy}` : "";
        return `  ${n.name} [${status}] about ${about}, ${new Date(n.updatedAt).toISOString().slice(0, 10)}${by}\n    ${n.note.replace(/\n/g, "\n    ")}`;
      });
      return `${node} (key ${key}): ${notes.length === 0 ? "no notes yet" : `${notes.length} note${notes.length === 1 ? "" : "s"}`}${lines.length > 0 ? `\n${lines.join("\n")}` : ""}`;
    })
    .join("\n\n");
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
    .command("notes <graph>")
    .description("List what this graph's agent nodes remember between runs (with.memory.node), and which notes are outdated")
    .option("--key <key>", "Only the node with this with.memory.node.key")
    .option("--flow <name>", "The top-level flow, when <graph> is used as its subgraph (default: this graph)")
    .option("--workspace <dir>", "Folder to check the tools' files in (default: runtime.workspace, else the current folder)")
    .option("--json", "Print JSON")
    .action(async (graph: string, opts: { key?: string; flow?: string; workspace?: string; json?: boolean }) => {
      const host = await openGraphMemory(graph);
      try {
        const workspace = opts.workspace !== undefined
          ? resolve(opts.workspace)
          : host.spec.runtime?.workspace ? resolveGraphWorkspace(host.spec, dirname(resolve(graph))) : process.cwd();
        const listing = await listFlowNotes(host.backend, host.identity, host.spec, workspace, opts);
        console.log(opts.json ? JSON.stringify(listing) : formatNodeNotes(listing));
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
