/**
 * Per-invocation list of the worktrees a subgraph's nodes created, filled as they are created.
 *
 * The child's `__worktrees` channel says the same thing, but it is only readable from a state a
 * finished step produced: a failure or an abort in the same step as (or right after) the `add` can
 * lose it. The subgraph node puts this list on the child's RunnableConfig, the `worktree` node
 * appends to it with {@link recordOwnWorktree}, and the subgraph node reads it when the invocation ends.
 */
export const OWN_WORKTREE_SINK_KEY = "__flowgraphOwnWorktreeSink";

export interface OwnWorktreeEntry {
  path: string;
  repo: string;
  branch?: string | undefined;
}

/** Called by a node that created a worktree. A no-op outside a subgraph. */
export function recordOwnWorktree(ctx: object, entry: OwnWorktreeEntry): void {
  const lg = (ctx as { _lgConfig?: { configurable?: Record<string, unknown> } })._lgConfig;
  const sink = lg?.configurable?.[OWN_WORKTREE_SINK_KEY];
  if (Array.isArray(sink)) sink.push({ ...entry });
}
