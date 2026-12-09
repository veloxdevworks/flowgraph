/**
 * Provider identity across wrappers.
 *
 * Hosts often wrap a provider adapter (call recording, metrics, retries) and
 * register the wrapper, while a graph's `imports: - providers:` module exports
 * the original. The compiler would then see two adapters with one name and
 * refuse the graph with PLUGIN_PROVIDER_COLLISION, although both are the same
 * provider. A wrapper declares what it wraps with {@link markProviderWrapper},
 * or by setting the {@link PROVIDER_WRAPS} own property itself (the key is a
 * global `Symbol.for`, so it works across copies of this package), and the
 * collision check compares the providers underneath.
 */

import type { ProviderAdapter } from "./types.js";

/** Own property on a wrapper adapter that holds the adapter it wraps. */
export const PROVIDER_WRAPS: unique symbol = Symbol.for("flowgraph.provider.wraps") as never;

/** Record on `wrapper` that it wraps `inner`, and return `wrapper`. */
export function markProviderWrapper<T extends ProviderAdapter>(wrapper: T, inner: ProviderAdapter): T {
  Object.defineProperty(wrapper, PROVIDER_WRAPS, {
    value: inner,
    enumerable: false,
    writable: false,
    configurable: true,
  });
  return wrapper;
}

/** The innermost adapter under any chain of marked wrappers. */
export function unwrapProvider(adapter: ProviderAdapter): ProviderAdapter {
  let current = adapter;
  const seen = new Set<ProviderAdapter>();
  while (!seen.has(current) && Object.prototype.hasOwnProperty.call(current, PROVIDER_WRAPS)) {
    seen.add(current);
    const inner = (current as unknown as Record<symbol, unknown>)[PROVIDER_WRAPS];
    if (inner === null || typeof inner !== "object") break;
    current = inner as ProviderAdapter;
  }
  return current;
}

/** True when `a` and `b` are the same adapter, or marked wrappers of the same adapter. */
export function isSameProvider(a: ProviderAdapter, b: ProviderAdapter): boolean {
  return a === b || unwrapProvider(a) === unwrapProvider(b);
}
