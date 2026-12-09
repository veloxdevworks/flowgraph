/**
 * Sandbox limits on memory. A node under a sandbox profile may use run memory
 * and only the long-term scopes its profile lists under `memory.read` /
 * `memory.write`; a profile without `memory` allows run memory alone (fail
 * closed). Nested profiles (a subgraph's or map's, then the node's) all apply.
 */
import type { ScopedMemory } from "./handle.js";
import { MemoryError, MEMORY_READ_PRECEDENCE, type MemoryScopeName } from "./types.js";

export interface MemoryAccess {
  read: ReadonlySet<MemoryScopeName>;
  write: ReadonlySet<MemoryScopeName>;
  /** Which profile set the limit, for messages. */
  label: string;
}

/** Profile entries as `ResolvedSandbox` carries them. */
export interface MemorySandboxProfile {
  label: string;
  memory?: { read?: readonly string[] | undefined; write?: readonly string[] | undefined } | undefined;
}

/** The access a profile stack allows, or undefined when no profile applies. */
export function memoryAccessOf(stack: readonly MemorySandboxProfile[]): MemoryAccess | undefined {
  if (stack.length === 0) return undefined;
  const all = new Set<MemoryScopeName>(MEMORY_READ_PRECEDENCE);
  let read = new Set(all);
  let write = new Set(all);
  for (const p of stack) {
    const r = new Set<string>(["run", ...(p.memory?.read ?? []), ...(p.memory?.write ?? [])]);
    const w = new Set<string>(["run", ...(p.memory?.write ?? [])]);
    read = new Set([...read].filter((s) => r.has(s)));
    write = new Set([...write].filter((s) => w.has(s)));
  }
  return { read, write, label: stack.at(-1)!.label };
}

function forbidden(access: MemoryAccess, what: "read" | "write", scope: string): MemoryError {
  return new MemoryError(
    "MEMORY_SCOPE_FORBIDDEN",
    `${access.label} does not allow memory ${what}s in scope ${scope} (allowed: ${[...access[what]].join(", ")})`,
  );
}

/**
 * `handle` limited to what `access` allows. Default reads skip scopes the
 * profile does not allow; naming one is MEMORY_SCOPE_FORBIDDEN, as is any
 * write to a scope not under `write`.
 */
export function restrictMemory(handle: ScopedMemory, access: MemoryAccess | undefined): ScopedMemory {
  if (!access) return handle;
  const readScopes = (scopes: MemoryScopeName[] | undefined): MemoryScopeName[] => {
    if (!scopes) return (handle.longTerm === false ? ["run" as const] : MEMORY_READ_PRECEDENCE).filter((s) => access.read.has(s));
    for (const s of scopes) if (!access.read.has(s)) throw forbidden(access, "read", s);
    return scopes;
  };
  const writable = (scope: MemoryScopeName): MemoryScopeName => {
    if (!access.write.has(scope)) throw forbidden(access, "write", scope);
    return scope;
  };
  return {
    scope: handle.scope,
    durable: handle.durable,
    longTerm: handle.longTerm,
    get: (key, opts) => handle.get(key, { ...opts, scopes: readScopes(opts?.scopes) }),
    search: (opts = {}) => handle.search({ ...opts, scopes: readScopes(opts.scopes) }),
    similarSubjects: (opts) => {
      if (!access.read.has("subject")) throw forbidden(access, "read", "subject");
      return handle.similarSubjects(opts);
    },
    put: async (scope, key, value, opts) => handle.put(writable(scope), key, value, opts),
    patch: async (scope, key, value, opts) => handle.patch(writable(scope), key, value, opts),
    increment: async (scope, key, field, by, opts) => handle.increment(writable(scope), key, field, by, opts),
    append: async (scope, key, item, opts) => handle.append(writable(scope), key, item, opts),
    delete: async (scope, key, opts) => handle.delete(writable(scope), key, opts),
    update: async (scope, key, fn, opts) => handle.update(writable(scope), key, fn, opts),
    ...(handle.propose ? { propose: async (scope, kind, key, value, opts) => handle.propose!(writable(scope), kind, key, value, opts) } : {}),
  };
}
