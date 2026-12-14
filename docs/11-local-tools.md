# 11 — Local Tools

Opt-in tool packages extend agent nodes with capabilities that need local I/O (filesystem, shell, etc.). They register **function tools** via `@flowgraph/core`'s `registerTool()` API so any provider (including LangChain) can invoke them.

## 1. Filesystem tools (`@flowgraph/tools-fs`, preview)

`@flowgraph/tools-fs` is a separately versioned preview package that registers the top-level `localTools` graph schema extension and provides sandboxed filesystem tools. The FlowGraph CLI registers it by default; programmatic hosts should import `@flowgraph/tools-fs` before loading graphs that declare `localTools`.

Declare in your graph:

```yaml
localTools:
  fs:
    workspaceRoot: "."              # resolved relative to graph cwd
    operations: [read, list, write] # default: [read, list] only
```

The CLI calls `registerFsTools()` on `flowgraph run` / `resume` when `localTools.fs` is present.

### Available tools

| Tool | Operation | Default |
|---|---|---|
| `fs_read` | Read a text file | enabled |
| `fs_list` | List a directory | enabled |
| `fs_write` | Create/overwrite a file | opt-in |
| `fs_edit` | Find/replace in a file | opt-in |
| `fs_delete` | Delete a file | opt-in |

Expose to an agent node:

```yaml
with:
  tools:
    - function: fs_read
    - function: fs_write
```

### Sandboxing

All paths must be **relative** to `workspaceRoot`. Absolute paths and `..` traversal are rejected. Symlink escapes are blocked via `realpath` checks. This cannot be disabled.

### Governance

**By category — node `approvals`:** `fs_read` and `fs_list` are `read` tools; `fs_write`, `fs_edit` and `fs_delete` are `write` tools, so `approvals: { write: ask }` asks before every change and lets reads run (see [Tool categories](#tool-categories)).

**Layer 1 — node `permission` (coarse):**

| Value | Behavior |
|---|---|
| `auto` (default) | Tool calls proceed unless a hook vetoes/interrupts |
| `ask` | Every tool call raises a HITL interrupt |
| `deny` | No tool calls allowed |

**Layer 2 — `runtime.hooks` (fine-grained):**

Gate specific tools (recommended for mutating fs ops):

```yaml
runtime:
  hooks:
    - on: agent:beforeToolCall
      where: { tool: fs_write }
      do: interrupt
      reason: "Approve filesystem write"
```

The CLI warns at startup if mutating `operations` are enabled without matching hooks, an `approvals` policy that asks about or refuses `write`, or `permission: ask` on an agent node.

### Example

See [examples/fs-agent](../examples/fs-agent/).

### Provider-native file tools

When using `provider: claude`, you can use Claude Agent SDK builtin tools (`Read`, `Edit`, `Bash`, …). They are **not** gated per call by `permission: ask` or `agent:beforeToolCall` hooks: `tools.builtin` lists them in the SDK's `allowedTools`, and Claude Code approves those calls before its `canUseTool` callback (where flowgraph governance runs) is reached. A node that combines them is refused with `APPROVAL_UNSUPPORTED` (see [08 — Providers](./08-providers.md)). Use `@flowgraph/tools-fs` function tools when you need per-call HITL on file operations; a builtin whose `fs_*` counterpart is registered (`Read`, `Write`, `Edit`, `Glob`) runs as that tool and is gated. To limit which paths, commands and hosts the builtins reach, give the node a [sandbox profile](#3-sandbox-profiles-per-node); that is checked in a `PreToolUse` hook, which Claude Code runs first.

For `provider: cursor`, Cursor's own tools (shell, file edits, search) cannot be gated per call and run whatever the node lists, so `permission: ask` is refused (`APPROVAL_UNSUPPORTED`). An `agent:beforeToolCall` hook scoped with `where.tool` to a `@flowgraph/tools-fs` function tool (`fs_write`, …) is enforced, but it does not stop Cursor editing files with its own tools; for approved file operations use a provider that routes every tool through flowgraph.

For `provider: langchain` (no native file tools), `@flowgraph/tools-fs` is the supported path.

### Tool categories

An approval policy (node `approvals`, `config.defaults.approvals`, the host's `runConfig.approvals`; see [03 §Approvals](./03-node-types.md#approvals)) asks about or refuses a tool call by its category. A call's category comes from the tool:

| Tool | Category |
|---|---|
| `fs_read`, `fs_list` | `read` |
| `fs_write`, `fs_edit`, `fs_delete` | `write` |
| `start_service`, `restart_service`, `stop_service` (`@flowgraph/node-service`) | `shell` |
| Any other registered function | its `registerTool({ category })`, else `other` |
| A builtin mapped onto a registered tool (`Read` → `fs_read`, …) | that tool's category |
| MCP tools (`tools: [{ mcp }]`) | `mcp`, or the `category` of the server's `mcpServers` entry (e.g. `computer` for a screen-control server) |
| Nodes and skills called as tools, `remember`, `forget`, `search_memory`, `list_services`, `service_status` | `other` |
| `ask_human`, `report_issue` | never asked about (the human channel, and bookkeeping) |
| Provider-native tools | by name: `Bash`/`Shell` `shell`; `Read`, `Glob`, `Grep`, `LS`, `NotebookRead` `read`; `Write`, `Edit`, `MultiEdit`, `NotebookEdit` `write`; `WebFetch`, `WebSearch` `network`; `Task`, `Agent`, `Skill`, `SlashCommand` `delegate`; `mcp__*` `mcp`; `TodoWrite`, `ExitPlanMode`, `BashOutput`, `KillShell` never asked about |

A shell call is `shell` whatever its command does; the gate does not read writes or hosts out of a command line. A provider tool flowgraph does not know is refused when the node's policy differs by category, and gets the policy's mode when every category has the same one.

```ts
registerTool({ name: "deploy", category: "shell", sandbox: "checked", handler });
registerTool({ name: "ask_operator", category: "other", approval: "exempt", handler }); // only for a human channel or pure bookkeeping
```

**Approvals and sandbox profiles.** A [sandbox profile](#3-sandbox-profiles-per-node) is the boundary of what a node can reach at all; approvals sit inside it. The gate checks the profile first, so a call outside it is refused with `SANDBOX_DENIED` before anyone is asked, and an approval never lets such a call run. Use the profile to say what is possible and approvals to say which of those calls a human sees first.

## 2. Programmatic registration

For embedded / test runners, call `registerFsTools` directly:

```ts
import { registerFsTools } from "@flowgraph/tools-fs";

registerFsTools({
  workspaceRoot: "/path/to/project",
  operations: ["read", "list", "write"],
});
```

Then compile/run the graph as usual.

## 3. Sandbox profiles (per node)

A sandbox profile says what one node may reach: which folders it may read, which it may write, which commands it may run, which network hosts it may contact and which MCP servers or tools it may call. It is plain data in the graph, not a hook, and every check against it lives in one place in the engine (`packages/core/src/sandbox/profile.ts`).

```yaml
sandboxes:
  docs-writer:
    read: [.]                    # readable roots; relative to the node's workspace, or absolute
    write: [docs]                # writable roots; these are readable too
    commands:                    # command patterns
      - git status
      - git diff *
      - pnpm test *
    network: [api.github.com, "*.npmjs.org"]
    mcp: [github:get*]           # MCP servers or tools (see "MCP servers under a profile")

nodes:
  - id: write-docs
    type: agent
    provider: claude
    sandbox: docs-writer         # a name from sandboxes, or an inline profile
    with:
      prompt: Update the docs for the change in src/.
      tools:
        - builtin: [Read, Edit, Bash, Grep]
```

Anything a profile does not list is refused. An omitted list allows nothing of that kind, so a profile with no `network` allows no hosts. A refused call fails with `SANDBOX_DENIED`; for an agent tool call, the model gets the message as the tool's error and can try something else.

**Command patterns** are words separated by spaces, matched against a program and its arguments. `*` inside a word matches any characters in that word (`--format=*`). A last word of `*` matches any remaining arguments, including none (`pnpm test *` matches `pnpm test` and `pnpm test --filter core`). `*` alone allows every command. Patterns are not regexes and are never passed to a shell.

**Hosts** are names, and only `http` / `https` URLs are allowed (so `WebFetch` of `file:///etc/passwd` is refused even with `network: ["*"]`): `api.github.com` matches only that host, `*.npmjs.org` matches its subdomains (not `npmjs.org` itself), and `*` matches any host.

### Where it is enforced

| What | How the profile is checked |
|---|---|
| Claude builtins (`Read`, `Write`, `Edit`, `Glob`, `Grep`, `Bash`, `WebFetch`, `WebSearch`, …) | In a `PreToolUse` hook, which Claude Code runs before its own allow rules. A builtin listed in `allowedTools` is still checked. A native tool the checker does not know is refused. |
| Other providers | An agent node with a profile runs only on a provider that declares `capabilities.sandboxProfiles`: Claude (above), LangChain and Deep Agents, whose tools all run through flowgraph. Every tool call goes through `checkToolCall`, before any `permission: ask` approval or `agent:beforeToolCall` hook; a hook that rewrites the arguments is checked again, and a native tool the checker does not know is refused. Cursor (its native tools cannot be checked; its SDK sandbox is on/off only) and the local CLI providers (`claude -p`, `codex exec`, `cursor-agent`, `grok`, which keep their own tools) are refused with `SANDBOX_UNSUPPORTED`, at compile when the profile is on the node and at run time when it is inherited. |
| Subagents and skills | Claude's `Task` / `Agent`, `Skill` and `SlashCommand` start work whose tool calls the profile never sees, so these tools are refused under a profile. |
| MCP tools and `mcp` nodes | Only the servers and tools in the profile's `mcp` list (see below). An agent is offered only the granted tools of its `tools: [{ mcp: … }]` servers, and every call is checked again. MCP servers the provider loads itself (Claude's own `mcp__…` tools) are not graph servers and are refused. |
| `fs_*` tools (`@flowgraph/tools-fs`) | In each tool, on the resolved real path, on top of the `workspaceRoot` sandbox. |
| `shell` nodes | Before spawn: the program and its arguments (or, with `shell: true`, the whole command line) and the working directory. |
| `script` nodes | Before spawn: `permissions.fsRead` must lie in the readable roots and `fsWrite` in the writable ones. `childProcess: true` needs `commands: ["*"]`. Node 22 cannot keep a script off the network, so there a script runs under a profile only with `network: ["*"]`; Node 25 and later withhold network from scripts. |
| Command skills | Before spawn, like a `shell` node. An executable skill runs its handler inside the engine process, which a profile cannot confine, so it is refused. |
| `http` nodes | The URL's host, and the host of every redirect, must be in `network`. Credentials headers are dropped on a redirect to another origin. |
| `map` and `subgraph` nodes | Their profile applies to every node inside them (see below). |

**Bash and shell command lines.** A line is split into its commands (`;`, `&&`, `||`, `|`, `&`, newlines). Every command must match a pattern. The working directory must be readable, since `ls` or `grep -r` with no path read it, so a profile for an agent or shell node usually lists `.` (the node's workspace) or a folder above it under `read`.

Every argument that names a path must be inside the readable roots, after links are followed one segment at a time (`lnk/..` is the parent of the link's target). An argument names a path when it contains `/`, starts with `.` or `~`, names an existing entry in the working directory, or follows option letters or `@` (`-C/etc`, `@/etc/passwd`); the values of `--flag=value`, `a:b` and `a,b` are checked the same way. The targets of programs and options known to write are checked against the writable roots instead: every operand of `rm`, `touch`, `mkdir`, `tee`, `chmod` and similar, the last operand of `cp`, `mv`, `ln`, `install` and `rsync`, the files of `sed -i`, and the values of `-o` and `--output`. A `>` / `>>` target must be inside the writable roots and a `<` source inside the readable ones. URLs in arguments must be `http` or `https` with a listed host; other schemes (`file:`, `ftp:`, `data:`) are refused. An argument with white space in it (a commit message, a search phrase) is treated as text and not checked.

A line is refused when it uses shell features whose effect cannot be known without running it: `$x`, `${x}`, `$(…)`, backticks, `$'…'` quoting, brace expansion (`{a,b}`, `{1..3}`), unquoted globs (`*`, `?`, `[`: the shell would expand them into paths, through links the check never sees; quote a pattern to pass it to the program as text), process substitution, here-documents, subshells and brace groups, and `~user`. A leading `NAME=value` assignment is refused, because variables such as `LD_PRELOAD` or `GIT_SSH_COMMAND` make an allowed program run other code. `cd`, `pushd` and `popd` are refused even when a pattern names them, because a later check could not follow the new directory.

**What a profile cannot see.** A command pattern grants a program. A program that runs code of its own or other programs (`python`, `node`, `sh -c`, `make`, `find -exec`, `xargs`, `git -c`, `npm run`) can reach whatever the operating system lets it, so only allow such programs where that is acceptable. Which other arguments a program writes to is not known in general: outside the programs and options listed above, an argument path is checked as a read. Network access by a command that is not a URL argument (`git push`, `npm install`) is not visible to these checks. Under Claude, Claude Code's own sandbox backs the profile for Bash (see [08 — Providers](./08-providers.md#3-adapter-claude-flowgraphprovider-claude)).

### MCP servers under a profile

An MCP server runs outside the engine, so a profile cannot check what its tools do. Instead the profile names the servers and tools a node may call:

```yaml
sandboxes:
  research:
    read: [.]
    mcp:
      - atlassian:getJiraIssue   # one tool
      - atlassian:search*        # tools whose names match; * matches any characters
      - browser                  # every tool and resource of the server
```

A grant is `server` (every tool, and resource reads) or `server:tool`, where `*` in the tool part matches any characters; `server:*` also allows resource reads, a tool pattern does not. The server is a name from `mcpServers` or, in Flowgraph Desktop, a connector. Profiles stack as everywhere else: every profile in the stack must grant the call. Lint reports a node whose own profile does not grant its `tools: [{ mcp }]` server, a listed `tools` entry or its `mcp` node call (`SANDBOX_MCP_DENIED`), and a grant naming a server that does not exist (`SANDBOX_MCP_UNKNOWN`).

**A grant trusts the server.** The profile's `read`, `write`, `commands` and `network` lists do not apply to what the server does, or to the engine's own connection to it: an `http` server's URL need not be in `network`, and a `stdio` server can reach whatever its process can. Grant only the servers, and preferably the specific tools, the node needs; a pattern such as `get*` keeps a research agent to read-only tools when the server names them that way.

**Registered function tools** run under a profile only when they say how they relate to one: `registerTool({ …, sandbox: "checked" })` for a tool that checks its own access (the `fs_*` tools, and `start_service` / `restart_service`, which check the command, working directory and ready URL and refuse `env`), or `sandbox: "none"` for one that touches no files, programs or hosts (`ask_human`, `list_services`). Any other function tool is refused with `SANDBOX_DENIED` under a profile.

### Which nodes take a profile

`sandbox` is accepted on `agent`, `shell`, `script`, `skill`, `subgraph`, `map` and `http` nodes, and on node types that reach nothing on the host (`function`, `router`, `hitl`, `wait`, …). Any other type is a validation error (`SANDBOX_UNSUPPORTED`).

Profiles stack. A `subgraph` (or `map`) node's profile applies to every node inside it, and a node an agent calls as a tool runs under the agent's profile as well as its own. Every profile in the stack must allow an access. A node type that cannot honor a profile fails with `SANDBOX_DENIED` when it runs under an inherited one.

Other diagnostics: `SANDBOX_UNKNOWN` (a name not declared under `sandboxes`) and `SANDBOX_NAMED_PLACED` (a node with `runsOn` must write its profile inline, because the worker receives the node and not the graph's `sandboxes`).
