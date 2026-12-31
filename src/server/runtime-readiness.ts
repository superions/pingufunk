import path from "node:path";
import { getDatabaseCacheScope } from "@/lib/database-identity";
import { createProcessSingleton } from "@/lib/process-singleton";
import { writesEnabled } from "@/lib/write-gate";
import { readBoundedProcess } from "./bounded-process";
import { getWorkerRuntimeState } from "./download-manager";

interface SchemaReadiness {
  ready: boolean;
  state: "compatible" | "unavailable" | "timeout";
}

interface ReadinessState {
  databaseScope: string;
  cache: { expires: number; value: SchemaReadiness } | null;
  pending: Promise<SchemaReadiness> | null;
}

function getReadinessState(): ReadinessState {
  const scope = getDatabaseCacheScope();
  const state = createProcessSingleton<ReadinessState>("server.runtimeReadiness", () => ({
    databaseScope: scope,
    cache: null,
    pending: null,
  }));
  if (state.databaseScope !== scope) {
    state.databaseScope = scope;
    state.cache = null;
    state.pending = null;
  }
  return state;
}

/** Full existing read-only schema/ledger checks run off the request's event loop. */
export async function getSchemaReadiness(): Promise<SchemaReadiness> {
  const state = getReadinessState();
  if (state.cache && state.cache.expires > Date.now()) return state.cache.value;
  if (state.pending) return state.pending;
  const check = readBoundedProcess(
    process.execPath,
    [path.join(process.cwd(), "scripts/check-database-schema.mjs")],
    3000,
    {
      // Internal read-only schema checker needs only the database selector vars, never API secrets.
      envOverrides: {
        DATABASE_URL: process.env.DATABASE_URL,
        DATABASE_URL_FILE: process.env.DATABASE_URL_FILE,
        DATABASE_PROVIDER: process.env.DATABASE_PROVIDER,
      },
    }
  ).then((result) => {
    const ready =
      result.state === "ok" && /^(sqlite|postgresql) schema ready\s*$/.test(result.output);
    const value: SchemaReadiness = {
      ready,
      state: ready ? "compatible" : result.state === "timeout" ? "timeout" : "unavailable",
    };
    if (state.pending === check) {
      // Latch compatible schema readiness for the current database scope while `/api/health?mode=ready`
      // continues executing a live bounded DB ping on every request (avoids spawning Node every 10s).
      // Unhealthy/timeout states still expire after 1s so recovery is observed promptly.
      state.cache = { expires: ready ? Number.POSITIVE_INFINITY : Date.now() + 1000, value };
    }
    return value;
  });
  state.pending = check;
  try {
    return await check;
  } finally {
    if (state.pending === check) state.pending = null;
  }
}

export function runtimeState(schema: SchemaReadiness) {
  const enabled = writesEnabled();
  return {
    liveness: "alive" as const,
    schema,
    writesEnabled: enabled,
    worker: { ...getWorkerRuntimeState(), ...(!enabled ? { state: "disabled" } : {}) },
  };
}

/** Bound awaiting a read; this is not cancellation or retry permission for a mutation. */
export async function boundedRuntimeRead<T>(operation: Promise<T>, timeoutMs = 3000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Runtime read unavailable")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
