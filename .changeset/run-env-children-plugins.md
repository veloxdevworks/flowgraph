---
"@flowgraph/core": patch
---

A host's per-invocation environment (`withEnvironment`) now reaches child runs started by `spawn` nodes and plugin providers:

- A spawned child still starts detached from its parent's run context (event attribution, usage ledger, secret redaction), but now runs in the spawning invocation's environment, so `currentEnvironment()` inside the child returns the same provider keys and host-resolved secrets as the parent instead of falling back to `process.env`. Children still read secrets only through their own `secrets:` declarations and node policy.
- `createPluginProvider` reads `apiKeyEnv` from `currentEnvironment()` when no `env` is passed (it read `process.env`).

**What to change:** nothing. Hosts that never call `withEnvironment` see no difference.
