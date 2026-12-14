import { AsyncLocalStorage } from "node:async_hooks";

const environments = new AsyncLocalStorage<NodeJS.ProcessEnv>();

/** Environment for this invocation. Hosts can isolate overlapping runs without mutating process.env. */
export function currentEnvironment(): NodeJS.ProcessEnv {
  return environments.getStore() ?? process.env;
}

/** Snapshot the host environment plus this invocation's overrides for its asynchronous lifetime. */
export function withEnvironment<T>(env: NodeJS.ProcessEnv | undefined, action: () => T): T {
  return environments.run({ ...currentEnvironment(), ...env }, action);
}

/**
 * Bind `action` to this invocation's environment, to run later from another async context (a
 * detached one, for example). Outside any `withEnvironment` it runs with whatever is current then.
 * Internal: not exported from the package.
 */
export function bindEnvironment<A extends unknown[], R>(action: (...args: A) => R): (...args: A) => R {
  const env = environments.getStore();
  if (!env) return action;
  return (...args) => environments.run(env, () => action(...args));
}
