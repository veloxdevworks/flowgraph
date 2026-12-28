---
"@flowgraph/server": patch
---

The Docker image ships only production dependencies, about a quarter of its former size. It still includes the LangChain vendor SDKs and the sqlite backend, and the build fails if any of them cannot be loaded.
