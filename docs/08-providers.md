# 08 — Providers (Agent-Node Backends)

An **agent** node delegates its agent loop to a **provider**. flowgraph defines a **pluggable provider interface** first, then ships adapters as optional packages so you install only the backends your graphs reference. v1 targets **Claude Agent SDK**, **Cursor SDK**, **OpenAI Codex SDK**, and a generic **LangChain ChatModel** adapter (LangChain is also built into `@flowgraph/core` for convenience).

## 1. Why an abstraction

- The hub-and-spoke agent loop (tool-calling, multi-step, structured output) is conceptually the same across backends; only the SDK calls differ.
- Decoupling lets graphs be **portable** (`provider:` swap) and lets the community add providers (Gemini, OpenAI Responses, local models) without touching core.
- Heavy SDKs (which may bundle native binaries — e.g. Claude Agent SDK ships a Claude Code binary) stay out of `@flowgraph/core`.

## 2. The `ProviderAdapter` interface

```ts
interface ProviderAdapter {
  name: string;                                   // "claude" | "cursor" | "codex" | "langchain" | ...
  capabilities: ProviderCapabilities;

  /** Run an agent loop until completion or interrupt. */
  run(req: AgentRequest, ctx: ProviderRunContext): Promise<AgentResult>;

  /** Optional streaming variant emitting step/token/tool events. */
  stream?(req: AgentRequest, ctx: ProviderRunContext): AsyncIterable<AgentEvent>;

  /** Validate provider-specific config + tools at compile time. */
  validate?(config: unknown): Diagnostics;
}

interface ProviderCapabilities {
  toolCalling: boolean;
  contextMessages?: boolean;       // sends AgentRequest.messages as chat turns (see 17-context.md)
  structuredOutput: boolean;       // native schema-constrained output
  streaming: boolean;
  builtinTools?: string[];         // e.g. ["Read","Edit","Bash","Glob","Grep","WebSearch"]
  mcp?: boolean;                   // can consume MCP servers as tools
  models?: string[];              // known model ids (for validation/autocomplete)
}

interface AgentRequest {
  system?: string;
  prompt: string;                  // rendered from {{ }} against state/input
  messages?: Message[];            // optional prior context (e.g. from a messages channel)
  tools: ToolSpec[];               // normalized tools (skills/nodes/builtin/mcp)
  schema?: JsonSchema;             // desired structured output
  model?: string;
  maxSteps?: number;
  maxTokens?: number;
  permission: "auto" | "ask" | "deny";
}

interface AgentResult {
  output: unknown;                 // structured (if schema) or { text }
  messages: Message[];             // final transcript (optional → messages channel)
  steps: AgentStep[];              // tool calls + reasoning trace (for events)
  usage: TokenUsage;               // tokens + cost estimate
  stopReason: "done" | "maxSteps" | "interrupted" | "error";
}
```

### Tool normalization

flowgraph converts a node's `with.tools` into provider-agnostic `ToolSpec`s, then each adapter maps them to its SDK:

| flowgraph tool ref | Becomes | Claude adapter | Cursor adapter | LangChain adapter |
|---|---|---|---|---|
| `skill: <name>` | skill-as-tool (schema = skill `inputs`) | SDK in-process tool / MCP tool | SDK tool | `DynamicStructuredTool` |
| `node: <id>` | node-as-tool | wrapped tool | wrapped tool | tool |
| `builtin: [...]` | provider-native tools | `allowedTools` | native tools | n/a (warn) |
| `mcp: <server>` | MCP server tools (expanded at run time) | MCP server config | MCP config | `StructuredTool` via hub |
| `mcp: <server>` + `tools: [...]` | allow-listed subset of server tools | same | same | same |

### MCP-first integrations (v1)

Graphs declare MCP servers once at the top level (familiar from Claude/Cursor):

```yaml
mcpServers:
  atlassian:
    transport: http
    url: "https://mcp.example.com/v1"
    headers:
      Authorization: "Bearer {{ secret.ATLASSIAN_TOKEN }}"
```

Two consumption modes share one client (`@flowgraph/mcp`):

1. **Deterministic** — `type: mcp` nodes call a specific tool or read a resource with arguments mapped from state.
2. **Agentic** — `{ mcp: atlassian }` under `agent.with.tools` expands the server's tools at run time and routes invocations through `ctx.invokeTool` (hooks, HITL, events).

```yaml
- id: triage
  type: agent
  provider: mock
  with:
    prompt: "Create a ticket if needed."
    tools:
      - mcp: atlassian
        tools: [create_issue, search_issues]   # optional allow-list
```

CLI: `flowgraph mcp tools <graph>` lists discovered tools per server. Remote OAuth servers use `auth.type: oauth2` plus `flowgraph mcp auth login <graph> <server>` (tokens in `.flowgraph/mcp-oauth/`, auto-refresh on run). Header/env bearer tokens remain supported for simpler server auth.

When a tool is invoked, the adapter calls back into flowgraph's runtime (`ctx.invokeTool`), so the call is contract-validated, event-emitting, and hook-able ([06](./06-events-and-hooks.md)).

**Governance layers:**

1. **Node `permission`** — `auto`, `ask` (interrupt every tool call), or `deny` (no tools). A node that sets none uses the host's default, `runConfig.permission` in `compileGraph` (`auto` when the host sets nothing). A host running graphs it does not fully trust sets `ask` or `deny`. That value is a default, not a ceiling: a node's own `permission: auto`, or `providers.claude.permissionMode` (for example `bypassPermissions`), still overrides it, so also gate untrusted graphs with hooks or a node policy.
2. **`runtime.hooks`** — fine-grained control per tool name on `agent:beforeToolCall` (`veto`, `interrupt`, mutate args). Recommended for side-effecting tools like `fs_write` ([11 — Local Tools](./11-local-tools.md)).

`permission: ask` and hook `do: interrupt` both route through HITL ([07 §HITL](./07-runtime-and-execution.md#5-human-in-the-loop)). Both run in flowgraph's tool gate (`checkToolCall`), once per call: inside `ctx.invokeTool` for flowgraph tools, and only where an adapter passes its native tools through the gate otherwise. An approval request raised during an SDK tool call suspends the node; it never reaches the model as a tool error or denial.

**Approval the provider cannot enforce is refused.** A node asks for approval when its effective `permission` is `ask` (its own, or the host's default) or an `agent:beforeToolCall` hook applies to it (by `where.nodeId`, `nodeType` and `where.tool`: on Claude, a hook counts unless it is scoped to a tool other than the node's native builtins; on Cursor, unless it is scoped to one of the node's flowgraph tools; on a local CLI, always). Such a node fails `flowgraph validate` and compile, and the agent node refuses it before calling the provider, with `APPROVAL_UNSUPPORTED` when:

- its provider is a local CLI (`kind: cli`, or a host's CLI fallback): the CLI runs every tool itself and cannot ask anyone (`--permission-mode dontAsk`). This holds for best-effort providers too; an approval that is silently skipped is not downgraded to a warning.
- its provider is Cursor, whatever tools the node lists: the adapter passes Cursor's local agent no tool allow-list, so its own tools (shell, file edits, search) always run, and they have no per-call callback. On Cursor every approval setting is refused except an `agent:beforeToolCall` hook scoped with `where.tool` to one of the node's flowgraph tools (function, node, skill or MCP tool, or a mapped builtin), which runs in `invokeTool`.
- its provider is Claude with `permissionMode: bypassPermissions` or `acceptEdits`, whatever tools the node lists: those modes let Claude run its own tools (all of them, or file edits) without calling `canUseTool`, so the same rules as on Cursor apply (only an `agent:beforeToolCall` hook scoped with `where.tool` to one of the node's flowgraph tools is accepted). `default`, `dontAsk` and `plan` keep the rule below.
- its provider is Claude and the node lists native builtins: Claude pre-approves them through `allowedTools` (and `dontAsk` denies anything not pre-approved). A builtin counts as native unless it is mapped onto a registered flowgraph tool (`Read` → `fs_read`, `Write` → `fs_write`, `Edit` → `fs_edit`, `Glob` → `fs_list`). Offline lint treats a builtin as mapped when that tool is registered in the process or the graph's `localTools.fs` enables it; the node checks the resolved tools again at run time.

On Claude, use flowgraph function tools instead (for files, `@flowgraph/tools-fs` through `localTools.fs`); on any of them, a provider that routes every tool through flowgraph, such as `langchain`. Adapters declare this with `capabilities.nativeToolGating: false`, and `capabilities.nativeTools: "always"` when their own tools run whatever the node lists (Cursor and the CLI providers).

### Declarative `providers` block (LangChain)

Graphs declare LLM backends once at the top level. The CLI builds and registers them on `flowgraph run` / `resume`:

```yaml
secrets: [ANTHROPIC_API_KEY]          # every apiKeyEnv must be declared

providers:
  main:
    kind: langchain
    vendor: anthropic          # openai | anthropic | xai | ollama | google | bedrock
    model: claude-3-5-sonnet-latest
    options: { temperature: 0 }
    baseUrl: http://localhost:11434   # optional (ollama, proxies)
    apiKeyEnv: ANTHROPIC_API_KEY      # optional override
    # region: us-east-1               # required for bedrock (AWS region)

config:
  defaults:
    provider: main
    model: claude-3-5-sonnet-latest   # used only for the default provider, after that provider's own model
```

**Shorthand:** `config.defaults.provider: anthropic` (bare vendor name) synthesizes a LangChain provider when no matching `providers` entry exists.

Install the vendor package you reference (`@langchain/anthropic`, `@langchain/openai`, `@langchain/aws`, etc.) and set the API key env var (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …). Ollama needs no key; set `baseUrl` if not localhost.

**Keys and `secrets:`.** A provider's `apiKeyEnv` must be listed in the graph's top-level `secrets:`; otherwise `flowgraph validate` and `compileGraph` report `SECRET_UNDECLARED` and the provider factory refuses to read it. A provider with a `baseUrl` and no `apiKeyEnv` sends the vendor's default key to that endpoint, so the default key (for example `ANTHROPIC_API_KEY` above) must be declared too. A provider with neither reads the vendor's default key without a declaration. Hosts building providers themselves pass the list as `secrets: spec.secrets` to `createLangChainProviderFromConfig`, `createClaudeProviderFromConfig`, `createCursorProviderFromConfig` and `createCodexProviderFromConfig`.

**AWS Bedrock** (`vendor: bedrock`): use an [inference-profile model ID](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-support.html) (e.g. `us.anthropic.claude-sonnet-4-20250514-v1:0`), set `region` on the provider entry, and authenticate via the AWS default credential chain — `AWS_PROFILE` / `~/.aws` files, or `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` (+ optional `AWS_SESSION_TOKEN`). There is no single API-key env for Bedrock. Note: the LangChain adapter constructs the chat model from the provider entry's `model` at build time and ignores per-node `model:` / `req.model` for LangChain vendors.

MCP OAuth tokens (`.flowgraph/mcp-oauth/`) are independent of LLM API keys — agent nodes reuse the same MCP hub as deterministic `mcp` nodes.

### Media providers (image / video / 3D)

`image`, `video` and `model3d` nodes use **media providers**, a separate interface from the agent `ProviderAdapter` (media generation is an async job, not an agent loop; see [ADR-0017](./adr/0017-generative-media-nodes-and-plugin-manifest.md)). Credentials are configured **once** in the same `providers:` block:

```yaml
providers:
  grok:   { kind: langchain, vendor: xai }      # agents AND images/video use this one entry
  gpt:    { kind: langchain, vendor: openai }   # agents AND image generation
  tripo:  { kind: media, vendor: tripo }        # dedicated media backend, no LLM side
  meshy:  { kind: media, vendor: meshy, apiKeyEnv: MESHY_KEY }   # MESHY_KEY listed in secrets:
```

- A `langchain` entry whose vendor has a registered media adapter (`xai`, `openai`) automatically **also** serves media under the same name, reusing its `apiKeyEnv` and `baseUrl`. The entry's `model` is an LLM model id and is not used for media; set `model:` on the media node instead.
- `kind: media` is for backends with no LLM side, or to pin separate credentials. Fields: `vendor`, `model`, `baseUrl`, `apiKeyEnv`, `options`. The key is read at call time through the run's secret provider (`env`/`dotenv`).
- A bare vendor name also works (`provider: xai` on a node) using that vendor's default key env var.
- A node without `provider:` uses `config.defaults.provider` when that provider can do the modality, otherwise the only provider that can, otherwise fails listing the candidates.
- **Third-party vendors:** a plugin loaded through `imports[].providers` calls `registerMediaVendor({ vendor, modalities, create })` (or `registerMediaProvider`) from `@flowgraph/media` (preview package; registered by default in `@flowgraph/cli`); `kind: media` entries then name the vendor. A `MediaProvider` implements `start` / `poll` / `fetch` / `cancel` and persists outputs through the supplied `saveOutput`.
**Reference vendors (`@flowgraph/media`)**, loaded automatically by the CLI and server. Written from each vendor's official docs (2026-11-05); **not yet exercised against the live APIs**. Model ids and prices move quickly, so check the vendor docs. Media model precedence is top-level node `model:`, then `with.model`, then the provider's `model`; the node overrides are passed through to the vendor.

| Vendor id | Use via | Serves | Key env (default) | Default model(s) | Notes |
|---|---|---|---|---|---|
| `xai` | `langchain` entry (vendor `xai`) or `kind: media` | image, video | `XAI_API_KEY` (also `GROK_API_KEY`) | `grok-imagine-image-2.0`, `grok-imagine-video-1.5` | Image generate + edit (up to 5 reference images); video is async, image-to-video with one input, reference images with several. No cancel endpoint. Reports actual cost. |
| `openai` | `langchain` entry (vendor `openai`) or `kind: media` | image | `OPENAI_API_KEY` | `gpt-image-2.5-sunburst` | Generations and edits (up to 16 inputs). Token-priced, so the cost is reported after the call. OpenAI's video API (Sora) was shut down on 2026-09-24, so there is no OpenAI video. |
| `tripo` | `kind: media` | model3d | `TRIPO_API_KEY` | `v3.1-20260211` | Text, single-image and multiview. GLB natively; other formats go through a paid convert step. Model URLs are short-lived, so the file is downloaded immediately. |
| `meshy` | `kind: media` | model3d | `MESHY_API_KEY` | Meshy `latest` | Text (preview then refine run as one job), image, multi-image. Formats: glb, fbx, obj, usdz, stl, 3mf. No price per credit is published, so no cost is reported. |
| `elevenlabs` | `kind: media` | audio (speech, sfx, music) | `ELEVENLABS_API_KEY` (also `XI_API_KEY`) | `eleven_v4`, `eleven_text_to_sound_v3`, `music_v2_5` | All synchronous. A voice may be an id or a name (looked up). Music needs a paid plan. `ogg`/`flac` are not offered; music has no `wav`. |

Suno has no public API today (invite-only partner beta), so there is no Suno adapter; see ADR-0017.

- On the hosted server, an untrusted author's `kind: media` entry is subject to the same endpoint checks as `langchain` entries (no `baseUrl`).

### Local CLI providers (`kind: cli`)

SDK providers keep their declared backend: a missing key fails with the configured environment-variable name, even when a local agent CLI is installed. To use a local agent and its login/billing, declare `kind: cli` explicitly. For OpenAI, the top-level `baseUrl` overrides `options.configuration.baseURL`; other client configuration fields are retained. For Anthropic and xAI it is passed as the client's own endpoint option (`anthropicApiUrl`, `baseURL`). Generated agent templates require choosing a model before running them.

When Claude Code, Cursor CLI, Codex, or Grok Build is installed on `PATH`, you can run agent nodes against that local CLI instead of an API key:

```yaml
providers:
  local:
    kind: cli
    vendor: claude          # claude | cursor | codex | grok
    # binary: claude        # optional override (defaults: claude, cursor-agent, codex, grok)
    # model: claude-sonnet-4.5
    # cwd: ./workspace
    # timeoutMs: 900000     # one CLI call; default 300000, 0 = only the node's own timeout
    # strict: true          # refuse nodes the CLI cannot fully honor (see below)
    # inheritEnv: [AWS_REGION, AWS_PROFILE]   # extra host variables (see below)
```

**Explicit backend:** `claude`, `cursor`, `codex`, and `langchain` entries always use their declared SDK/API backend in the flowgraph CLI. An installed CLI does not change credential selection or billing. Choose `kind: cli` when local-agent execution is intended. A host may still fall back to a local CLI for those kinds (Flowgraph Desktop does when no API key is set); such an entry takes the same settings under `cliFallback: { strict, timeoutMs, binary, inheritEnv }`.

**What reaches the CLI.** The CLI provider is single-shot (prompt → text) and the installed CLI runs its own agent loop. flowgraph passes what each CLI accepts:

| | Claude Code | Codex | Grok Build | Cursor Agent |
|---|---|---|---|---|
| `with.thinking.effort` | `--effort` | `-c model_reasoning_effort` (`max` → `xhigh`) | `--effort` | — |
| `tools.builtin` | `--allowedTools` and `--tools` (Read, Edit, Write, Bash, Glob, Grep, WebSearch, WebFetch, NotebookEdit, TodoWrite, Task) | — | — | — |
| `tools.mcp` | `--mcp-config` (a 0600 temp file) + `--strict-mcp-config`, tools allowed as `mcp__<server>__<tool>` | — | — | — |
| `tools.function/skill/node` | — | — | — | — |
| `with.images` | — | — | — | — |
| sandbox profile | — | — | — | — |

MCP servers reach Claude Code only when the host's MCP hub can hand over a server's resolved launch config (`McpHub.launchConfig`; the flowgraph CLI and Desktop do, for stdio servers and HTTP servers with header auth). An OAuth server stays with the hub, and its tools are not available to the CLI.

**Best effort, or strict.** By default a CLI provider runs a node whose settings it cannot honor, without them: a node with a sandbox profile runs **unsandboxed**, `with.thinking` fields the CLI has no flag for are dropped, and tools it cannot take are left out. Lint warns on each affected node (`SANDBOX_NOT_ENFORCED`, `PROVIDER_SETTING_IGNORED`, `PROVIDER_TOOLS_UNSUPPORTED`) and the run log repeats it. Set `strict: true` (or `cliFallback.strict` on a fallback) to refuse those nodes instead, as before: a sandbox becomes `SANDBOX_UNSUPPORTED` and a thinking field `PROVIDER_CONFIG_ERROR`, both errors. Images are always an error (`PROVIDER_IMAGE_INPUT_UNSUPPORTED`): the node could not do its job without them.

Cursor CLI (`vendor: cursor`) is always invoked with `-p --trust` so headless Desktop/sidecar runs skip the workspace-trust prompt. Claude CLI uses `-p --permission-mode dontAsk` (Claude `-p` already skips its trust dialog), so a tool runs only if it is in `--allowedTools`. Neither path passes `--force` / `--yolo` / `--always-approve` (those auto-allow shell commands).

CLI providers close stdin after passing the prompt in arguments and enforce a five-minute wall-clock timeout per call unless `timeoutMs` says otherwise. A stalled child fails with the provider/binary name and timeout. Programmatic hosts set `createCliProvider({ timeoutMs, strict, env })`; `env` adds variables to the CLI's environment (for example a token: Cursor Agent reads `CURSOR_API_KEY`, Grok Build `XAI_API_KEY`). Codex uses `exec --skip-git-repo-check`, so ordinary non-git working folders are supported.

**The CLI's environment.** A CLI process does not get the whole host environment, so one vendor's CLI never sees another vendor's key or the secrets a host resolved for the graph. It gets (`cliProviderEnv` in `@flowgraph/core`):

- the default child allowlist: `PATH`, `HOME`, `TMPDIR`, `TEMP`, `TMP`, `LANG`, `LC_ALL`, `SystemRoot`, `WINDIR`;
- proxy and CA settings: `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY` (upper and lower case), `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`;
- profile, terminal and system settings the CLI finds its own login and shell with: `USER`, `LOGNAME`, `SHELL`, `TERM`, `COLORTERM`, `NO_COLOR`, `TZ`, `LC_CTYPE`, `LANGUAGE`, `SSH_AUTH_SOCK`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME`, `XDG_RUNTIME_DIR`, and on Windows `USERPROFILE`, `USERNAME`, `APPDATA`, `LOCALAPPDATA`, `HOMEDRIVE`, `HOMEPATH`, `ComSpec`, `PATHEXT`, `SystemDrive`, `ProgramFiles`, `ProgramFiles(x86)`, `ProgramData` (matched in any case on Windows, where variable names are case-insensitive);
- its own vendor's variables, by prefix, except a secret the host resolved for a graph (`resolveSecretLayers`) other than the vendor's default key (`ANTHROPIC_API_KEY`, `CURSOR_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY`/`GROK_API_KEY`) or the provider's own `apiKeyEnv`, so an `ANTHROPIC_ADMIN_KEY` resolved for another graph stays out:

  | vendor | prefixes |
  |---|---|
  | `claude` | `ANTHROPIC_`, `CLAUDE_` |
  | `cursor` | `CURSOR_` |
  | `codex` | `OPENAI_`, `CODEX_` |
  | `grok` | `XAI_`, `GROK_` |

- the names in the provider's `inheritEnv` (`cliFallback.inheritEnv` on a fallback);
- then the provider's `env` option (programmatic hosts), which wins.

Anything else the CLI needs goes in `inheritEnv`: for Claude Code on Bedrock `CLAUDE_CODE_USE_BEDROCK` is already passed by prefix, add `AWS_REGION`, `AWS_PROFILE` (or `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`); on Vertex `CLOUD_ML_REGION`, `ANTHROPIC_VERTEX_PROJECT_ID` (by prefix) and `GOOGLE_APPLICATION_CREDENTIALS`; for a tool that calls GitHub, `GH_TOKEN`. `inheritEnv` follows the same rule as shell `with.inheritEnv` ([02 §7a](./02-graph-spec.md#7a-secrets-declared-credentials)): a name that is a secret by its name (`AWS_ACCESS_KEY_ID`, `GH_TOKEN`, `GOOGLE_APPLICATION_CREDENTIALS`) or that the host resolved as a secret must be in the graph's `secrets:` list, or validate and the run fail with `SECRET_UNDECLARED`; a declared name's value is redacted from logs and outputs, and node policy `blockSecrets` refuses it. Other names (`AWS_REGION`, `CLOUD_ML_REGION`) pass by name.

```yaml
secrets: [AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN]
providers:
  bedrock:
    kind: cli
    vendor: claude
    inheritEnv: [AWS_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN]
```

The flowgraph CLI passes `inheritEnv` for `kind: cli`. A host that builds CLI providers itself passes `cliFallbackOptions(cfg).inheritEnv` (and `.apiKeyEnv`) to `createCliProvider({ inheritEnv, apiKeyEnv })`.

### Capabilities and lint

Every adapter declares what it supports in `capabilities`: `path` (`sdk`, `api` or `cli`), `toolCalling`, `mcp`, `builtinTools`, `structuredOutput`, `imageInput`, `thinking` (the `with.thinking` fields it maps), `sandboxProfiles`, `nativeToolGating` (whether its native tools pass flowgraph's approval gate; `false` on Claude, Cursor, Codex and the CLI providers, unset where every tool goes through `invokeTool`), `nativeTools` (`"always"` when its own tools run whatever the node lists, as on Cursor, Codex and the CLI providers; `"listed"` or unset when only the builtins the node lists), and `bestEffort`. `flowgraph validate` and `compileGraph` check each agent node against its provider: a sandbox, thinking field or image the provider cannot honor is an error, or a warning on a best-effort provider; tools it cannot take are a warning; approval it cannot enforce is always an error (`APPROVAL_UNSUPPORTED`, above). Offline validation knows the built-in kinds without loading their packages (`claude`, `cursor`, `codex` and `langchain` take images; `kind: cli` takes none).

## 3. Adapter: Claude (`@flowgraph/provider-claude`)

Wraps `@anthropic-ai/claude-agent-sdk` (`query({ prompt, options })`). Maps:

- `tools.builtin` → `options.allowedTools` (pre-approval) and `options.tools` (the builtins offered: exactly the node's, so a node that lists `[Read, Grep, Glob]` is never offered `Bash`, and a node that lists none is offered no builtins; flowgraph's own tools come through `mcpServers`) (`Read`, `Edit`, `Bash`, `Glob`, `Grep`, `WebSearch`, `WebFetch`, `Skill`, ...).
- `tools.skill/node` → in-process SDK MCP tools (`createSdkMcpServer` / `tool`) that call back into flowgraph.
- `tools.mcp` → MCP server config.
- `schema` → structured output via a final tool/`output` contract.
- `permission` → SDK permission mode / `canUseTool` callback (→ flowgraph HITL). Unattended runs default to `dontAsk`, which denies every tool that is not pre-approved without calling `canUseTool`; `permission: ask` uses `default`, which sends those tools to `canUseTool`. Builtins listed in `allowedTools` are approved by Claude Code before `canUseTool` is reached, so `permission: ask` and `agent:beforeToolCall` hooks cannot gate them, and a node that combines them is refused (`APPROVAL_UNSUPPORTED`). Flowgraph tools (functions, skills, nodes, MCP) are gated in flowgraph either way. Set `providers.claude.permissionMode` to override the mode; `bypassPermissions` and `acceptEdits` skip `canUseTool` for Claude's own tools, so approval settings on that provider's nodes are refused (`APPROVAL_UNSUPPORTED`) unless they are an `agent:beforeToolCall` hook scoped with `where.tool` to a flowgraph tool.
- Streams SDK messages → `agent.step` / `agent.tool.call` / `agent.token` events.
- `sandbox` (node) → a `PreToolUse` hook that checks every native tool call against the node's [sandbox profile](./11-local-tools.md#3-sandbox-profiles-per-node) and denies what it does not allow. Hooks run before Claude Code's allow rules, so builtins listed in `allowedTools` are checked too, and a native tool the checker does not know is denied. As a second layer, Claude Code's own sandbox is turned on for Bash (`sandbox.enabled`, no `allowUnsandboxedCommands`, `network.allowedDomains` from the profile's hosts unless it allows `*`), and readable roots outside the working directory are passed as `additionalDirectories`. The hook is the enforcement; the SDK sandbox depends on the platform (it needs bubblewrap on Linux).
- `with.images` → one streamed user message whose content is the prompt text followed by base64 `image` blocks. The bytes are read from the checksummed workspace snapshots at the call and never stored in history or replay. A prompt without images is still sent as a plain string. History is sent as a text transcript, so images from earlier turns are refused (see [03 — Node types](./03-node-types.md)).

```yaml
- id: implement
  type: agent
  provider: claude
  model: claude-sonnet-4.5
  with:
    tools:
      - builtin: [Read, Edit, Bash, Grep]
      - skill: run-tests
    prompt: "Implement: {{ state.task }}"
```

Provider-specific settings (such as `permissionMode` and `cwd`) live in the top-level `providers:` entry rather than inside `with:` on individual nodes:

```yaml
providers:
  claude:
    kind: claude
    model: claude-sonnet-4.5
    permissionMode: acceptEdits   # default | acceptEdits | bypassPermissions | plan | dontAsk
    cwd: "{{ run.workspace }}"
    apiKeyEnv: ANTHROPIC_API_KEY  # optional override; must be listed in secrets:
```

Auth: `ANTHROPIC_API_KEY` (env/secret, or `apiKeyEnv` override). Requirements documented for preflight (Node ≥ 18; bundled binary).

The Agent SDK has no `apiKey` option: Claude Code reads its key from the environment it is started with. When the adapter has a key (from `apiKeyEnv`, the default `ANTHROPIC_API_KEY` read by the factory, or `apiKey` passed to `createClaudeProvider`), it starts Claude Code with the host environment plus `ANTHROPIC_API_KEY` set to that key, and without `ANTHROPIC_AUTH_TOKEN` or `CLAUDE_CODE_OAUTH_TOKEN`, which Claude Code would otherwise prefer or fall back to. The host's own `process.env` is not changed. The child environment is a copy of `process.env`, the same one the SDK uses when no key is set; values a host scopes to one invocation with `withEnvironment` are used to look up the key, not as the rest of the child environment. A programmatic `createClaudeProvider({ apiKeyEnv })` reads that variable at run time. With no key at all, the SDK's own environment handling is left alone.

**Thinking.** `with.thinking` (or the provider-level `thinking` default) maps onto the SDK's `thinking` and `effort` options. The deprecated `maxThinkingTokens` is never sent.

| `with.thinking` | SDK option |
| --- | --- |
| `mode: adaptive` | `thinking: { type: "adaptive" }`: the model decides when and how much to think |
| `mode: disabled`, or `budgetTokens: 0` | `thinking: { type: "disabled" }` |
| `budgetTokens: N` (with or without `mode: enabled`) | `thinking: { type: "enabled", budgetTokens: N }` |
| `effort: low \| medium \| high \| xhigh \| max` | `effort` |

`mode: enabled` needs a `budgetTokens` above 0, and `adaptive` or `disabled` with a `budgetTokens` fails validation. A node that sets `mode` or `budgetTokens` replaces both provider defaults as a pair, so a node budget never mixes with a provider-level `adaptive`. `effort` is overridden on its own and works with any mode. Unset leaves the model's default. Which modes and effort levels a model accepts is up to the model: adaptive thinking needs a model that supports it, and newer models may treat a budget as on or off. `modelParams` is a Cursor field and fails validation here.

```yaml
providers:
  claude:
    kind: claude
    thinking: { mode: adaptive, effort: medium }   # default for this provider's nodes

nodes:
  - id: plan
    type: agent
    provider: claude
    with:
      prompt: "Plan the migration"
      thinking: { effort: high }                    # this node only; mode stays adaptive
  - id: summarize
    type: agent
    provider: claude
    with:
      prompt: "Summarize the plan"
      thinking: { mode: disabled, effort: low }
```

**Settings isolation.** Claude Code runs with `settingSources: []`, so `~/.claude/settings.json`, project `.claude/` settings, their hooks, `env` and `apiKeyHelper`, and `CLAUDE.md` are not loaded. Since SDK 0.3 an omitted `settingSources` loads all of them; the adapter pins the empty list to keep the 0.1.x behavior.

**SDK requirements.** `@flowgraph/provider-claude` needs `@anthropic-ai/claude-agent-sdk` `^0.3.337` and `zod` 4 as peers. The SDK itself has peer dependencies on `@anthropic-ai/sdk` and `@modelcontextprotocol/sdk`, and installs Claude Code as a native binary from a platform package (`@anthropic-ai/claude-agent-sdk-<os>-<arch>`), so do not skip optional dependencies when installing.

```bash
pnpm add @flowgraph/provider-claude @anthropic-ai/claude-agent-sdk @anthropic-ai/sdk @modelcontextprotocol/sdk zod@^4
```

**`options`.** Only `options.models` (the model ids `flowgraph validate` accepts) is read. Every other setting is a typed field, and the bag is never forwarded to the SDK, so keys such as `apiKey` or `permissionMode` in `options` fail validation instead of overriding the typed fields.

## 4. Adapter: Cursor (`@flowgraph/provider-cursor`)

```yaml
providers:
  cursor:
    kind: cursor
    model: composer-2.5
    runtime: local              # local | cloud
    apiKeyEnv: CURSOR_API_KEY   # optional override; must be listed in secrets:
```

Wraps `@cursor/sdk` (`Agent.create`/`prompt`/`stream`). Maps the same `AgentRequest` onto the Cursor agent loop, exposing skills/nodes as `local.customTools` and streaming run messages into flowgraph events. Supports Cursor's local vs. cloud runtime selection via `providers.cursor.runtime` (declare separate provider entries if different nodes need `local` vs. `cloud`). Auth via `CURSOR_API_KEY` (or `apiKeyEnv`), surfaced to preflight.

Local runs always set `local.trust: true` (same idea as Cursor CLI `--trust`): flowgraph has already chosen the workspace, and there is no TTY to answer a trust prompt. That is not `--force` / `--yolo` (auto-allow shell).

**Images (`with.images`).** The first message of a run is the SDK's user message, `{ text, images: [{ data, mimeType }] }`, with the image bytes inline as base64 from the checksummed workspace snapshots. The adapter never hands Cursor a URL to fetch, so the host's outbound policy stays the only place a remote image is downloaded. Schema repair turns are text only. History is sent as a text transcript, so images from earlier turns are refused. Usage estimates add each image's token estimate.

**Structured output (`with.schema`).** The Cursor SDK has no output-schema option, so the adapter reports `structuredOutput: false`. It adds the schema to the agent instructions, parses JSON out of the final reply, and checks it with the same draft-07 validator the agent node uses. When the reply does not match, the adapter sends a follow-up turn on the same Cursor agent with the validation errors and the schema, and checks the new reply. It does this at most `outputRepairs` times (0–2, default 2), and each repair is another billed Cursor run that is counted in the node's usage. Each repair emits an `agent.step` event with `type: "output.repair"`, the attempt number and the errors. If the last reply still does not match, the node fails with `AGENT_OUTPUT_INVALID`. An invalid schema, or an `outputRepairs` outside 0–2, fails before the first Cursor run (`AGENT_SCHEMA_INVALID`, `PROVIDER_CONFIG_INVALID`) and is never repaired. Every repair turn's estimated usage is included in the node's `agent.usage` total, which is emitted once when the call finishes; if a later turn throws, the turns already sent are still counted. An aborted node cancels the current run and starts no further repair turn. The adapter caches only the final result for replay, so a resumed node does not repeat repairs.

```yaml
providers:
  cursor:
    kind: cursor
    outputRepairs: 1   # 0 turns repair off
```

**Thinking.** The Cursor SDK has no effort enum or thinking budget. It takes model parameters, `model.params`, whose ids and values come from `Cursor.models.list()` for the account and model. `with.thinking.modelParams` (static values, not templates; merged key by key over the provider-level `thinking.modelParams`) is sent as `model.params`, and only ids and values that list names are accepted, from a model's `parameters` or its `variants`. The model may be named by id or alias. Before the first run that sets parameters, the adapter lists the account's models once and fails the node with `PROVIDER_MODEL_PARAM_UNKNOWN` before creating an agent if a parameter, value or model is not listed. A failed listing fails the node with `PROVIDER_MODEL_LIST_FAILED` (retryable) and is tried again on the next run; a successful one is kept for the adapter's lifetime. A host that passes `modelCatalog` (the list it already has) to `createCursorProvider` gets the same check in `validate()`, so `flowgraph validate` and compile reject it. Without a catalog, `validate()` cannot check offline and leaves it to the run. `budgetTokens` is a Claude field and fails validation here, on a node or as a provider default.

```yaml
providers:
  cursor:
    kind: cursor
    model: gpt-5
    thinking:
      modelParams: { reasoning: medium }   # ids and values from Cursor.models.list()
```

**`options`.** Only `options.models` is read; other keys fail validation and are never forwarded to the SDK.

**Sandbox profiles.** A node with a [sandbox profile](./11-local-tools.md#3-sandbox-profiles-per-node) cannot run on Cursor. Its native tools (shell, file edits, search) never reach flowgraph, and the pinned SDK's `sandboxOptions` is on/off only, so it cannot hold them to the profile's roots, commands or hosts. `validate()` reports an error and the node is refused with `SANDBOX_UNSUPPORTED`. Use `provider: claude` or a LangChain provider.

**Governance note:** Custom tools (skills/nodes/functions) go through flowgraph's tool gate in `ctx.invokeTool`, once per call. Cursor's native tools (shell, file edits, search) have no per-call callback and run whatever the node lists, so approval settings on a Cursor node are refused (`APPROVAL_UNSUPPORTED`) unless they are an `agent:beforeToolCall` hook scoped with `where.tool` to one of its flowgraph tools; `permission: ask`, or an unscoped hook, is refused even when the node lists only function tools. For approved operations, use a provider that routes every tool through flowgraph, such as `langchain`. `permission: ask` is not mapped onto Cursor's model-based `autoReview`.

```yaml
providers:
  cursor-cloud:
    kind: cursor
    runtime: cloud

nodes:
  - id: refactor
    type: agent
    provider: cursor-cloud
    with:
      tools: [{ skill: search-codebase }, { node: open-pr }]
      prompt: "Refactor {{ state.module }} to remove the deprecated API."
```

## 4a. Adapter: Codex (`@flowgraph/provider-codex`)

```yaml
providers:
  codex:
    kind: codex
    model: gpt-5-codex
    sandboxMode: read-only       # read-only (default) | workspace-write | danger-full-access
    apiKeyEnv: CODEX_API_KEY     # optional override; must be listed in secrets:
    thinking: { effort: high }   # optional default; `max` runs as `xhigh`
    outputRepairs: 1             # 0-2, default 2
    codexPath: /opt/bin/codex    # optional; default: bundled binary, else `codex` on PATH
```

Wraps `@openai/codex-sdk`, which starts the `codex` CLI per turn and reads its JSONL events (`Codex.startThread`, `Thread.runStreamed`). Install `@flowgraph/provider-codex` and `@openai/codex-sdk`.

**Binary.** The `codex` binary is found in this order: `codexPath` (SDK `codexPathOverride`), the binary bundled with `@openai/codex` when it is installed (npm users), then `codex` on PATH (the user's own CLI, found with the same detection as `kind: cli`). With none of them, a run fails before any turn with `PROVIDER_BINARY_MISSING` (not retryable) and `validate()` warns; install Codex (`npm i -g @openai/codex` or `brew install codex`) or set `codexPath`. Hosts that do not ship the ~400 MB native binary (such as Flowgraph Desktop) rely on the last two.

 This is the SDK backend; `kind: cli` with `vendor: codex` still runs `codex exec` directly and is unchanged. `cliFallback` takes the `codex` CLI settings like the other SDK kinds.

**Auth.** The key is `apiKeyEnv`, else `CODEX_API_KEY`, then `OPENAI_API_KEY`, and is handed to the SDK as `apiKey` (the CLI sees it as `CODEX_API_KEY`). With no key the adapter still runs, and the Codex CLI uses its own login (`codex login`); `validate()` warns about it. The Codex process gets an explicit environment (the same allowlist as `kind: cli` with `vendor: codex`), not the whole host environment.

**Mapping.**

| `AgentRequest` | Codex SDK |
|---|---|
| `prompt`, `system` | Turn input. The SDK has no system-prompt option, so `system` is put before the prompt in the same text |
| `images` | Written to a temp directory for the call, passed as `{ type: "local_image", path }`, removed afterwards (first turn only) |
| `schema` | `outputSchema` (native), then checked with the engine's validator; up to `outputRepairs` follow-up turns on the same thread. `with.schema` has to be acceptable to the OpenAI structured-output API (for example `additionalProperties: false`) |
| `model` | `ThreadOptions.model` |
| `thinking.effort` | `modelReasoningEffort` (`max` becomes `xhigh`; Codex has no higher level). `mode`, `budgetTokens` and `modelParams` are refused |
| workspace / `cwd` | `workingDirectory`, with `skipGitRepoCheck: true` |
| abort | The run's `AbortSignal` is passed to the SDK, which kills the Codex process |
| usage | `turn.completed.usage`: `input_tokens` minus cached tokens, `output_tokens`, and cache read/write counts, per turn. Tokens only: add the model to `runtime.budget.prices` for `maxUSD` (`BUDGET_USD_UNPRICED`) |
| events | Shell, file changes, MCP calls and web searches become `agent.tool.call` / `agent.tool.result` and steps; agent messages and reasoning become steps |

`sandboxMode` defaults to `read-only` (it is always passed, so a user's `~/.codex/config.toml` cannot widen it), and the approval policy is `never`, as nobody can answer a prompt in a headless run.

**Not supported.** The SDK has no tool callback, no approval hook and no per-thread MCP wiring, so:

- Flowgraph tools (`function`, `skill`, `node`, `mcp` entries in `with.tools`) cannot be given to Codex. `validate()` reports an error and the node is refused at run time with `PROVIDER_TOOLS_UNSUPPORTED`, before any turn. `builtin` lists are only a warning: Codex keeps its own shell, file edits and search whatever the node lists, bounded by `sandboxMode`.
- Codex's own tool calls never pass `agent:beforeToolCall` or `permission: ask` (`nativeToolGating: false`, `nativeTools: "always"`), so such a node is refused (`APPROVAL_UNSUPPORTED`), as on Cursor and the CLI providers. `permission: deny` is not enforced.
- Sandbox profiles are refused (`SANDBOX_UNSUPPORTED`); only Codex's coarse `sandboxMode` applies.
- `maxSteps` and `maxTokens` are not passed, and history is rendered into the prompt text (no chat turns).
- MCP servers can only come from the user's own Codex config (`~/.codex/config.toml`), outside flowgraph's control.

For tool-gated work, use `claude` or `langchain`.

## 5. Adapter: LangChain (built into `@flowgraph/core`)

The "works with any model" baseline. Wraps a LangChain `ChatModel` (`@langchain/anthropic`, `@langchain/openai`, etc.) and implements the agent loop with bound tools (`bindTools`) + a tool-execution cycle, or delegates to LangGraph's prebuilt ReAct agent. `schema` uses `withStructuredOutput`. A node `model` override and `with.maxTokens` are applied to a new instance of the chat model's class, built from the fields the original was constructed with (`ChatOpenAI`, `ChatAnthropic` and the other LangChain chat models read both from constructor fields, not call options). Tool binding and `withStructuredOutput` start from that instance. For a model that cannot be rebuilt this way, pass `withModelOverrides` to `createLangChainProvider`; otherwise the overrides go as call options, which chat model clients may ignore, and compile warns for each node that sets them. No provider-native `builtin` tools (`validate()` warns if requested); skills/nodes/MCP work as `StructuredTool`s.

Install a LangChain vendor package for your model (e.g. `pnpm add @langchain/openai`) and set the matching API key env var. The adapter itself ships with `@flowgraph/core` — no separate flowgraph provider package required.

```yaml
providers:
  classifier:
    kind: langchain
    vendor: openai
    model: gpt-4o
    options: { temperature: 0 }

nodes:
  - id: classify
    type: agent
    provider: classifier
    with:
      schema: { type: object, properties: { label: { type: string } }, required: [label] }
      prompt: "Classify: {{ state.text }}"
```

## 6. Selection, defaults, and validation

- Provider and model come only from the node's top-level `provider` / `model` fields plus `config.defaults`. Model choice is the node `model`, then the provider's own model, then `config.defaults.model` only when the node uses `config.defaults.provider`. `config.defaults.model` without `config.defaults.provider` is ignored, and validate warns about it. A default model does not replace another provider's model. Retry and timeout are not part of `config.defaults`: use `runtime.retry` / `runtime.timeoutDefault`, or set `retry` / `timeout` on the node.
- On `flowgraph run`, the CLI reads `providers:` from the graph YAML, constructs LangChain adapters from the built-in core provider, or lazy-loads `@flowgraph/provider-claude` / `@flowgraph/provider-cursor` / `@flowgraph/provider-codex` by `kind`, and passes them to `compileGraph({ providers })`. Missing vendor packages or API keys fail fast with install/env hints.
- `validate()` runs at compile time and during `flowgraph validate`: unknown model (when the provider lists known ids), builtin tools unsupported by the provider, or other options the provider cannot honor ⇒ diagnostics before any model call. Compile errors stop compilation; compile warnings are logged, listed on `compiled.diagnostics`, and included in every run result's `issues`. Offline, `flowgraph validate` checks LangChain entries in `providers:` (known model from `model`, builtin tools) and calls `validate()` on providers registered in the process, without loading vendor packages or calling the network. A node `model` override and `with.maxTokens` are forwarded by the LangChain adapter; providers that cannot honor an option must report it from `validate()` instead of ignoring it.

## 7. Registering a custom provider (`kind: plugin`)

To supply a pre-built adapter programmatically, pass it to `compileGraph(spec, { providers: [gemini] })`:

```ts
import { defineProvider } from "@flowgraph/core";

export const gemini = defineProvider({
  name: "gemini",
  capabilities: { toolCalling: true, structuredOutput: true, streaming: true, mcp: false },
  async run(req, ctx) { /* call the Gemini SDK, run tool loop, return AgentResult */ },
  async *stream(req, ctx) { /* yield AgentEvents */ },
  validate(config) { /* ... */ return []; },
});
```

To expose a configurable third-party provider that graphs configure via `providers.<name>` with `kind: plugin`, export a `ProviderPlugin` with `defineProviderPlugin` and import it via `imports[].providers` (or register it with `registerProviderPlugin`):

```ts
import { defineProviderPlugin } from "@flowgraph/core";
import { z } from "zod";

export default defineProviderPlugin({
  name: "acme/gemini",
  optionsSchema: z.object({
    temperature: z.number().min(0).max(2).optional(),
    region: z.string().default("us-central1"),
  }).strict(),
  create(options, ctx) {
    return {
      name: ctx.name,
      capabilities: { toolCalling: true, structuredOutput: true, streaming: true, mcp: false },
      async run(req, runCtx) { /* call Gemini with validated options and ctx.apiKey */ },
    };
  },
});
```

```yaml
imports:
  - providers: ./providers/gemini.mjs

secrets: [GEMINI_API_KEY]

providers:
  gemini:
    kind: plugin
    plugin: acme/gemini
    model: gemini-2.5-pro
    apiKeyEnv: GEMINI_API_KEY
    options:
      temperature: 0.2
```

The compiler validates `options` against the plugin's `optionsSchema` / `validateOptions` before calling `create()`, failing with `PROVIDER_OPTIONS_INVALID` on invalid options or `PROVIDER_PLUGIN_NOT_FOUND` when no matching plugin is registered. Imported providers are scoped to the compiled graph rather than mutating the global provider registry. This keeps the agent-node ecosystem open ([Vision §differentiator](./00-vision.md#2-the-idea)).

## 8. Environment variables (quick reference)

| Provider | Package | Primary env var | Optional overrides |
|----------|---------|-----------------|-------------------|
| LangChain / OpenAI | `@flowgraph/core` (built-in) + `@langchain/openai` | `OPENAI_API_KEY` | `apiKeyEnv`, `baseUrl` in `providers` block |
| LangChain / Anthropic | `@flowgraph/core` (built-in) + `@langchain/anthropic` | `ANTHROPIC_API_KEY` | `vendor: anthropic` |
| LangChain / xAI | `@flowgraph/core` (built-in) + `@langchain/xai` | `XAI_API_KEY` | `vendor: xai` |
| LangChain / Google | `@flowgraph/core` (built-in) + `@langchain/google-genai` | `GOOGLE_API_KEY` | `vendor: google` |
| LangChain / Ollama | `@flowgraph/core` (built-in) + `@langchain/ollama` | _(none)_ | `baseUrl: http://localhost:11434` |
| LangChain / Bedrock | `@flowgraph/core` (built-in) + `@langchain/aws` | `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`, or `AWS_PROFILE` | `vendor: bedrock`, `region`, inference-profile `model` ID |
| Claude Agent SDK | `@flowgraph/provider-claude` | `ANTHROPIC_API_KEY` | `apiKeyEnv`, `permissionMode`, `cwd`, `thinking` (`mode`, `budgetTokens`, `effort`) in `providers.claude` |
| Cursor SDK | `@flowgraph/provider-cursor` | `CURSOR_API_KEY` | `apiKeyEnv`, `runtime: local\|cloud`, `thinking`, `outputRepairs` |
| Codex SDK | `@flowgraph/provider-codex` | `CODEX_API_KEY` (then `OPENAI_API_KEY`; or the Codex CLI login) | `apiKeyEnv`, `sandboxMode`, `thinking.effort`, `outputRepairs` |

MCP OAuth tokens (`.flowgraph/mcp-oauth/`) and LLM API keys are independent. For MCP setup, OAuth flows, and CI patterns, see [15 — MCP operations](./15-mcp-operations.md).

## 9. Cost & pricing tables

Adapters may report `costUSD`; media providers may also supply pre-call estimates. The runtime ships no vendor prices; for providers that report tokens only, the graph can list its own rates in `runtime.budget.prices` (see [Prices for providers that report tokens only](07-runtime-and-execution.md#prices-for-providers-that-report-tokens-only)).

**LangChain vendors (including Bedrock):** the adapter records tokens after every real model call, including native structured finalization, before executing tools. It does not populate `costUSD`; list the model's rates in `runtime.budget.prices` (see [Prices for providers that report tokens only](07-runtime-and-execution.md#prices-for-providers-that-report-tokens-only)) so `maxUSD` can cap it. Offline validation emits `BUDGET_USD_UNPRICED` when a LangChain, Cursor or Codex node (including a configured alias) uses `budget.maxUSD` and neither its model nor its provider has a price; runtime accounting also warns about unpriced calls. An unpriced call never becomes a known zero-dollar call.

## 10. Agent completion and retries

`with.schema` validates the final output against JSON Schema draft-07, including nested objects, arrays, required fields, enums, formats, and additional-property restrictions. Validation does not coerce data or remove fields. Invalid schemas/outputs fail with `AGENT_SCHEMA_INVALID`/`AGENT_OUTPUT_INVALID`. LangChain uses native structured output when supported. With tools, a constrained finalization call follows the tool loop; this can add one model call. Otherwise the final text must parse as valid JSON matching the schema. The Cursor adapter, which has no native structured output, spends up to two follow-up turns showing the model the validation errors before the node fails (see [section 4](#4-adapter-cursor-flowgraphprovider-cursor)). Vendor/model API restrictions still apply; OpenAI models that require the Responses API can set `options.useResponsesApi: true`.

Tools are explicit. To offer issue reporting, add `tools: [{ function: report_issue }]`; it is no longer injected into every call. Recoverable tool-handler exceptions become `{ isError: true, error: { code, message } }` tool results, allowing the model to recover. Permission denial, interrupts, replay mismatches, cancellation, and non-retryable runtime failures still propagate. MCP `isError` fails deterministic nodes and becomes a recoverable tool failure inside an agent.

Exhausting `with.maxSteps` fails with `AGENT_MAX_STEPS` (including `partialOutput` on the error) instead of reporting success. Configured LangChain models force SDK `maxRetries` to zero. Configure the node's `retry` policy for bounded retries with `node.retry` events; raw models supplied to `createLangChainProvider` remain the caller's responsibility.


## 11. Paid-call accounting contract

Providers that own a model loop should set `capabilities.callAccounting: true`
and wrap each actual vendor call with `ctx.meterCall(invoke, { usage })`.
`usage(result)` returns `TokenUsage` or `undefined` when the outcome is unknown.
Call the meter only for real calls; reuse cached responses without metering.
The meter persists an admission receipt before invoking the vendor and records
usage before control can reach a tool/HITL interrupt. It emits the usage event;
do not emit the same usage again or charge an aggregate `AgentResult.usage`.
Use `errorUsage(error)` for usage reported by a failed call, and
`errorOutcomeUnknown(error)` when reported partial usage does not establish its
final outcome. Classify a failure as known zero only when the individual request
was rejected before a response; a timeout or a failed multi-call SDK operation
does not establish that nothing was billed. Uncertain receipts remain inspectable
and can be explicitly reconciled using the usage CLI/API.

Legacy adapters remain supported: the runtime meters one provider operation,
deduplicating emitted usage against `result.usage`. Their internal calls cannot
be guarded individually. The native DeepAgents SDK is likewise metered at its
SDK operation boundary; its LangChain fallback uses per-model-call admission.
A native SDK error marked non-retryable propagates instead of triggering a
second provider call. SDKs that hide internal model loops require their own
internal limits; use the LangChain loop for per-model-call budget admission.

`with.streaming: true` uses a LangChain model's real `stream` method for ordinary
model calls and emits `agent.token` with `{ text }` for each text chunk. Usage
is charged once after the assembled response. Native constrained finalization
uses the SDK's structured invocation and does not manufacture token events from
the completed object. Models without a stream method use ordinary invocation.
