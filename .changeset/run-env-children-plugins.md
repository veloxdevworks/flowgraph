---
"@flowgraph/core": patch
---

A host's per-invocation environment (`withEnvironment`) now reaches child runs started by `spawn` nodes and plugin providers:

- A spawned child still starts detached from its parent's run context (event attribution, usage ledger, secret redaction), but now runs in the spawning invocation's environment, so `currentEnvironment()` inside the child returns the parent's environment instead of falling back to `process.env`: provider keys and host-layered secrets (the `values` of `resolveSecretLayers`) included, the same as an embedded subgraph sees. `{{ secret.X }}` in a child still needs the child's own `secrets:` declaration, and node policy (`blockSecrets`) still applies. A child that outlives its parent keeps that environment until it settles.
- A `shell` node that inherits a secret by name (`with.inheritEnv`) now registers its value for redaction, so it is masked in outputs, state and events like a `{{ secret.X }}` read. A host-resolved name counts as a secret when the host passed the `values` object of `resolveSecretLayers` to `withEnvironment` unchanged. Such a name must also be in the reading graph's own `secrets:` (see the `secrets:` / `inheritEnv` change in this release). This applies to embedded subgraphs and same-graph shell nodes too.
- `createPluginProvider` reads `apiKeyEnv` from `currentEnvironment()` when no `env` is passed (it read `process.env`). The key is read once, when the graph is compiled, so a host that sets provider keys with `withEnvironment` must compile inside the run's environment.

**What to change:** nothing. Hosts that never call `withEnvironment` see no difference. Hosts that copy or merge `resolveSecretLayers(...).values` before `withEnvironment` should pass the object itself, so inherited secrets are redacted.
