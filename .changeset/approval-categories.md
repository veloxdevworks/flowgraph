---
"@flowgraph/core": minor
"@flowgraph/spec": minor
"@flowgraph/tools-fs": minor
"@flowgraph/node-service": minor
"@flowgraph/cli": minor
---

Opt-in approval policies by tool category. An agent node's `approvals` (beside `sandbox`), the graph's `config.defaults.approvals` and the host's `compileGraph(spec, { runConfig: { approvals } })` set `allow`, `ask` or `deny` for one or all of the categories `shell`, `write`, `read`, `network`, `computer`, `mcp`, `delegate` and `other`. They combine per category and the strictest wins, so a node can tighten the graph's or host's policy but never loosen it; embedded subgraphs inherit the parent's. The default stays `allow`. `with.permission: ask` (or the host's `runConfig.permission: ask`) is the same as `approvals: ask` and goes through the same gate. `approvals` on a node that is not an agent is an error (`APPROVALS_UNSUPPORTED`).

Every tool call passes one gate in core, once: `permission: deny`, the sandbox profile, the category's mode (`deny` refuses, `ask` raises an `approval` interrupt), then `agent:beforeToolCall` hooks. Registered tools declare `registerTool({ category })`: `fs_read` and `fs_list` are `read`, `fs_write`, `fs_edit` and `fs_delete` are `write`, the service lifecycle tools are `shell`; MCP tools are `mcp` unless the `mcpServers` entry sets `category`; anything else is `other`. `ask_human` (`approval: "exempt"`) and `report_issue` are never asked about. `nativeToolCategory` classes Claude and Cursor style native tools; one flowgraph does not know is refused when the policy differs by category.

The approval interrupt keeps `kind: "approval"`, `data.tool` and `data.args`, and adds `callId`, `category`, `provider`, `nodeId` and a `preview` (command, path, URL and host). A resume of `{ approved: false, reason }` puts the reason in the denial. An approval now releases only the call it was asked for: the gate records the call before it asks, and a resumed node whose agent asks for a different call at that point fails with `APPROVAL_CALL_MISMATCH` instead of running it. A replayed tool call also skips the interrupt answers it consumed, so a later question or approval in the same node gets its own answer rather than an earlier one.

`APPROVAL_UNSUPPORTED` now covers category policies, at lint, compile and run time: a node is refused when its policy asks or refuses a category its provider's own tools can exercise (any category on Cursor, local CLIs and Claude with a bypassing `permissionMode`; on Claude, the categories of the node's native builtins). LangChain, Deep Agents, `mock` and dry runs accept every category. New provider capability `approvals: { categories }` for native tools an adapter stops itself (none yet). Not yet supported: approval of Claude's and Cursor's own tools, per-category exceptions, grants and timeouts. The CLI's warning about mutating `localTools.fs` operations without approval gates also accepts an `approvals` policy that asks about or refuses `write`.

**What to change:** nothing for existing graphs. To ask before shell commands and file changes, add `approvals: { shell: ask, write: ask }` to an agent node or under `config.defaults`. Hosts can set `runConfig.approvals` as a floor every graph keeps.
