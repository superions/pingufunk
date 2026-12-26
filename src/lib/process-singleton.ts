const PREFIX = "pingufunk.singleton.";
const SUFFIX = ".v1";

/**
 * Store process-wide runtime state on `globalThis` under a stable `Symbol.for` key so
 * separate Next.js server chunks (instrumentation, API routes, Newznab/SAB) share one
 * coherent instance instead of splitting caches, registries, or secret tables.
 */
export function createProcessSingleton<T>(name: string, init: () => T): T {
  const key = Symbol.for(`${PREFIX}${name}${SUFFIX}`);
  const holder = globalThis as Record<PropertyKey, unknown>;
  if (!(key in holder)) {
    holder[key] = init();
  }
  return holder[key] as T;
}

/** Remove one process singleton slot (used by restart-simulation tests). */
export function deleteProcessSingleton(name: string): void {
  const key = Symbol.for(`${PREFIX}${name}${SUFFIX}`);
  delete (globalThis as Record<PropertyKey, unknown>)[key];
}
