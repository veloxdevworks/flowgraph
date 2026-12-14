import { AsyncLocalStorage } from "node:async_hooks";

const environments = new AsyncLocalStorage<NodeJS.ProcessEnv>();

/** Value maps from {@link resolveSecretLayers}: their names are host secrets once entered with withEnvironment. */
const secretValueMaps = new WeakSet<object>();
/** Names in an entered environment whose values a host resolved as secrets. */
const hostSecretNames = new WeakMap<NodeJS.ProcessEnv, ReadonlySet<string>>();

/** Mark a map of resolved secret values, so names entered from it count as host secrets. Internal. */
export function markSecretValues<T extends object>(values: T): T {
  secretValueMaps.add(values);
  return values;
}

/**
 * True when `name` came into this invocation's environment as a host-resolved secret: from the
 * `values` of {@link resolveSecretLayers} passed to {@link withEnvironment} as is, here or in an
 * enclosing call. Internal: not exported from the package.
 */
export function isHostSecretName(name: string): boolean {
  const env = environments.getStore();
  return env ? (hostSecretNames.get(env)?.has(name) ?? false) : false;
}

/** Environment for this invocation. Hosts can isolate overlapping runs without mutating process.env. */
export function currentEnvironment(): NodeJS.ProcessEnv {
  return environments.getStore() ?? process.env;
}

/** Snapshot the host environment plus this invocation's overrides for its asynchronous lifetime. */
export function withEnvironment<T>(env: NodeJS.ProcessEnv | undefined, action: () => T): T {
  const parent = environments.getStore();
  const merged = { ...currentEnvironment(), ...env };
  const inherited = parent ? hostSecretNames.get(parent) : undefined;
  const added = env && secretValueMaps.has(env) ? Object.keys(env) : [];
  if (inherited || added.length > 0) hostSecretNames.set(merged, new Set([...(inherited ?? []), ...added]));
  return environments.run(merged, action);
}

/**
 * Bind `action` to this invocation's environment, to run later from another async context (a
 * detached one, for example). Outside any `withEnvironment` it runs with whatever is current then.
 * The bound environment object (host-resolved secrets included) stays referenced until the
 * returned function and every run it starts are released, so a detached child that outlives its
 * parent keeps it until the child settles.
 * Internal: not exported from the package.
 */
export function bindEnvironment<A extends unknown[], R>(action: (...args: A) => R): (...args: A) => R {
  const env = environments.getStore();
  if (!env) return action;
  return (...args) => environments.run(env, () => action(...args));
}
