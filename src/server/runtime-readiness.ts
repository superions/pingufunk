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
  /** Latched once schema compatibility is proven for the current DB identity (no periodic re-spawns). */
  verified: SchemaReadiness | null;
  /** Short negative cache on transient failure/timeout so startup recovery retries cleanly. */
  negativeCache: { expires: number; value: SchemaReadiness } | null;
  pending: Promise<SchemaReadiness> | null;
}

function getReadinessState(): ReadinessState {
  const scope = getDatabaseCacheScope();
  const state = createProcessSingleton<ReadinessState>("server.runtimeReadiness", () => ({
    databaseScope: scope,
    verified: null,
    negativeCache: null,
    pending: null,
  }));
  if (state.databaseScope !== scope) {
    state.databaseScope = scope;
    state.verified = null;
    state.negativeCache = null;
    state.pending = null;
  }
  return state;
}

/**
 * Verify read-only schema/ledger compatibility once per boot/database identity and latch it.
 * Ongoing `/api/health?mode=ready` probes reuse the verified latch with 0 child process spawns
 * and only execute a lightweight time-bounded live DB query.
 */
export async function getSchemaReadiness(): Promise<SchemaReadiness> {
  const state = getReadinessState();
  if (state.verified) return state.verified;
  if (state.negativeCache && state.negativeCache.expires > Date.now()) {
    return state.negativeCache.value;
  }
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
      if (ready) {
        state.verified = value;
        state.negativeCache = null;
      } else {
        state.negativeCache = { expires: Date.now() + 1000, value };
      }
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
