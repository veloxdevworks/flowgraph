---
"@flowgraph/core": minor
"@flowgraph/cli": minor
---

Saved flow versions no longer copy secrets. `saveFlowVersion` leaves out `.env` and `.env.*` (templates such as `.env.example` are kept), private keys and keystores (`*.pem`, `*.key`, `id_ed25519`, …) and tool credential files (`.netrc`, `.npmrc`, `.pypirc`, `.pgpass`) at any depth, plus whatever the flow folder's new `.flowignore` (gitignore syntax, `!` re-includes) names. The save's notes list what was left out.

**What to change:** run `flowgraph flow scrub [flow]` (or `scrubFlowVersions(flowDir)`) once per flow to remove secrets from versions saved earlier; `--dry-run` lists them first. Rotate any secret that was committed or shared from a `versions/` folder.
