---
"@flowgraph/core": patch
---

A host that wraps a provider (for example to record calls) no longer makes a graph that imports the same provider fail with `PLUGIN_PROVIDER_COLLISION`. A wrapper declares the adapter it wraps with `markProviderWrapper(wrapper, inner)`, or by setting the `Symbol.for("flowgraph.provider.wraps")` own property, and the compiler keeps the host's wrapper when the imported provider is the one underneath. New exports: `PROVIDER_WRAPS`, `markProviderWrapper`, `unwrapProvider`, `isSameProvider`. A different provider with the same name, or an unmarked wrapper, is still refused.
