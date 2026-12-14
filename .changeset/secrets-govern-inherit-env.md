---
"@flowgraph/core": minor
"@flowgraph/spec": minor
"@flowgraph/cli": minor
---

`secrets:` now governs every way a graph reads a credential from the host environment, including shell `with.inheritEnv` and skill vars, and each graph reads only the names it declares itself.

- A shell `inheritEnv` name that is a secret must be in the graph's own `secrets:`, or the node fails with `SECRET_UNDECLARED`; its value is redacted. A name is a secret when it is a built-in provider key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY`, `XAI_API_KEY`, `GROK_API_KEY`, `CURSOR_API_KEY`), a provider `apiKeyEnv` of the graph, a credential-looking name (any case: a `_`-separated part that is `KEY`, `API_KEY`/`APIKEY`, `TOKEN`, `AUTHTOKEN`, `SECRET`, `PAT`, `PASSWD` or `DSN`, `PASSWORD`/`CREDENTIAL`/`PRIVATE_KEY` anywhere, or `AWS_ACCESS_KEY_ID`/`DATABASE_URL`), or a name the host resolved with `resolveSecretLayers`. Validate and compile report the first three (including in inline subgraphs and map bodies at any depth); the last fails when the node runs. Other names (`CI`, `NODE_ENV`) still pass by name, undeclared and unredacted. `blockSecrets` still refuses secret names with `SECRET_REFERENCE_BLOCKED`.
- This holds in inline and file subgraphs and in spawned children: each declares what it reads, with no inheritance from its parent.
- A command skill's `env.vars` entry whose name is a secret is treated as `secret: true` (declared or rejected, and redacted); a var whose name the graph declares is redacted whatever its name.
- `collectSecretDeclarations` now follows the child graphs `spawn` nodes start, so hosts resolve a spawned child's declared secrets before the run (a literal `.yaml` target only; a templated `uses` is not collected).
- Local CLI providers (`kind: cli` and CLI fallbacks) no longer get the whole host environment: only the default allowlist, proxy/CA, terminal, profile and Windows system variables (matched in any case on Windows), their own vendor's prefixed variables (`ANTHROPIC_*`/`CLAUDE_*`, `CURSOR_*`, `OPENAI_*`/`CODEX_*`, `XAI_*`/`GROK_*`) except host-resolved secrets other than the vendor's default key or the provider's `apiKeyEnv`, the provider's `inheritEnv` and its `env` option.
- New `providers.<name>.inheritEnv` on `kind: cli` (and `cliFallback.inheritEnv`): host variables the CLI inherits by name, for example AWS or Google Cloud settings for Claude Code on Bedrock or Vertex, or `GH_TOKEN`. Same rule as shell `inheritEnv`: a secret name must be declared (validate reports it; the run checks host-resolved names) and is redacted. The flowgraph CLI passes it; `cliFallbackOptions` returns it (and `apiKeyEnv`) for hosts to pass to `createCliProvider({ inheritEnv, apiKeyEnv })`.
- New exports: `cliProviderEnv`, `CLI_VENDOR_ENV_PREFIXES`, `CLI_VENDOR_KEY_ENVS`, `CLI_NETWORK_ENV`, `CLI_PROFILE_ENV`, `isSecretLikeEnvName`, `undeclaredEnvNameMessage`. `pickHostEnv` takes an optional platform.

**What to change:** add every credential a graph inherits by name (`inheritEnv`, skill vars, CLI provider `inheritEnv`) to that graph's `secrets:`, in each subgraph and spawned child that reads it, even when the value is not sensitive but the name looks like a credential. A CLI provider that needs other host variables lists them in `inheritEnv`.
