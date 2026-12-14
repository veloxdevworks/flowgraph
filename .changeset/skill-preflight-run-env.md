---
"@flowgraph/skills": patch
"@flowgraph/core": patch
---

Skill preflight reads the run's environment when the caller does not pass one. The engine installs `currentEnvironment`, so a key set for that run counts and a key left out does not. The process environment is left unchanged.
