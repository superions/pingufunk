import { prisma, writeTransaction } from "./db";
import { getDatabaseCacheScope } from "./database-identity";
import { isPrismaErrorCode, PingufunkError } from "./errors";
import { describeError, logger } from "./logger";
import { createProcessSingleton } from "./process-singleton";

/**
 * Monotonic server-side Web-UI session epoch stored in Config.
 * Hidden from `/api/settings` and config backup exports via the `internal.` prefix.
 */
export const UI_SESSION_EPOCH_KEY = "internal.uiSessionEpoch.v1";

const EPOCH_CACHE_TTL_MS = 30_000;
const EPOCH_FORMAT_RE = /^(?:0|[1-9]\d{0,11})$/;
const MAX_EPOCH = 999_999_999_999;
const MAX_CAS_ATTEMPTS = 5;

export class UiSessionEpochUnavailableError extends PingufunkError {
  constructor(message = "Web UI session state is temporarily unavailable") {
    super(message, {
      code: "UI_SESSION_EPOCH_UNAVAILABLE",
      httpStatus: 503,
    });
  }
}

class CorruptUiSessionEpochError extends UiSessionEpochUnavailableError {
  constructor() {
    super("Stored Web UI session epoch is invalid");
  }
}

interface UiSessionEpochState {
  scope: string | null;
  epoch: number | null;
  loadedAtMs: number;
  mutationGeneration: number;
  inFlight: { scope: string; promise: Promise<number> } | null;
}

function getEpochState(): UiSessionEpochState {
  return createProcessSingleton<UiSessionEpochState>("auth.uiSessionEpoch", () => ({
    scope: null,
    epoch: null,
    loadedAtMs: 0,
    mutationGeneration: 0,
    inFlight: null,
  }));
}

function parseStoredEpoch(raw: string | null | undefined): number {
  if (raw === null || raw === undefined) return 0;
  if (!EPOCH_FORMAT_RE.test(raw)) {
    throw new CorruptUiSessionEpochError();
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_EPOCH) {
    throw new CorruptUiSessionEpochError();
  }
  return parsed;
}

async function readEpochFromDb(): Promise<number> {
  let row: { value: string } | null;
  try {
    row = await prisma.config.findUnique({
      where: { key: UI_SESSION_EPOCH_KEY },
      select: { value: true },
    });
  } catch (error) {
    logger.warn("Auth", "Could not read Web-UI session epoch from database", describeError(error));
    throw new UiSessionEpochUnavailableError();
  }
  return parseStoredEpoch(row?.value);
}

/**
 * Resolve the current monotonic Web-UI session epoch with a 30s DB-scoped cache.
 * - Corrupt DB values always fail closed (`UiSessionEpochUnavailableError`, HTTP 503).
 * - Transient DB errors fail closed if no epoch has ever been loaded for this DB scope;
 *   if a verified epoch is already cached for this single-replica scope and `bypassCache`
 *   is not requested, the cached monotonic epoch is preserved (never downgraded to 0).
 */
export async function getUiSessionEpoch(options?: { bypassCache?: boolean }): Promise<number> {
  const bypassCache = Boolean(options?.bypassCache);
  const state = getEpochState();
  const scope = getDatabaseCacheScope();
  const now = Date.now();

  const hasScopedCache = state.scope === scope && state.epoch !== null;
  if (!bypassCache && hasScopedCache && now - state.loadedAtMs < EPOCH_CACHE_TTL_MS) {
    return state.epoch!;
  }

  if (!bypassCache && state.inFlight && state.inFlight.scope === scope) {
    return state.inFlight.promise;
  }

  const startGeneration = state.mutationGeneration;
  const loadPromise = (async () => {
    try {
      const dbEpoch = await readEpochFromDb();
      // Never let a stale read that started before a concurrent revocation overwrite
      // the cache with an older epoch.
      if (state.mutationGeneration === startGeneration) {
        state.scope = scope;
        state.epoch = dbEpoch;
        state.loadedAtMs = Date.now();
        return dbEpoch;
      }
      if (state.scope === scope && state.epoch !== null) {
        return Math.max(dbEpoch, state.epoch);
      }
      return dbEpoch;
    } catch (error) {
      if (error instanceof CorruptUiSessionEpochError) {
        if (state.scope === scope) {
          state.epoch = null;
          state.loadedAtMs = 0;
        }
        throw error;
      }
      if (!bypassCache && state.scope === scope && state.epoch !== null) {
        return state.epoch;
      }
      throw error instanceof UiSessionEpochUnavailableError
        ? error
        : new UiSessionEpochUnavailableError();
    }
  })();

  if (!bypassCache) {
    state.inFlight = { scope, promise: loadPromise };
    const clearInFlight = () => {
      if (state.inFlight?.promise === loadPromise) {
        state.inFlight = null;
      }
    };
    void loadPromise.then(clearInFlight, clearInFlight);
  }

  return loadPromise;
}

/**
 * Best-effort boot warmup so the first authenticated request hits a warm epoch cache.
 * Never throws or blocks server startup.
 */
export async function warmUiSessionEpoch(): Promise<void> {
  try {
    await getUiSessionEpoch({ bypassCache: true });
  } catch {
    /* Non-fatal: proxy/auth endpoints still fail closed if DB remains unavailable. */
  }
}

/**
 * Atomically increment the persisted Web-UI session epoch across SQLite and PostgreSQL
 * using optimistic CAS inside `writeTransaction`. Immediately invalidates all previously
 * issued `v1` and older `v2` session cookies.
 */
export async function revokeAllUiSessions(): Promise<number> {
  const state = getEpochState();
  const scope = getDatabaseCacheScope();
  state.mutationGeneration += 1;

  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    try {
      const nextEpoch = await writeTransaction(async (tx) => {
        const existing = await tx.config.findUnique({
          where: { key: UI_SESSION_EPOCH_KEY },
          select: { value: true },
        });
        if (!existing) {
          await tx.config.create({
            data: { key: UI_SESSION_EPOCH_KEY, value: "1" },
          });
          return 1;
        }
        const current = parseStoredEpoch(existing.value);
        if (current >= MAX_EPOCH) {
          throw new UiSessionEpochUnavailableError("Session epoch limit reached");
        }
        const candidate = current + 1;
        const updated = await tx.config.updateMany({
          where: { key: UI_SESSION_EPOCH_KEY, value: existing.value },
          data: { value: String(candidate) },
        });
        if (updated.count !== 1) {
          return null;
        }
        return candidate;
      });

      if (nextEpoch !== null) {
        const monotonicEpoch =
          state.scope === scope && state.epoch !== null
            ? Math.max(state.epoch, nextEpoch)
            : nextEpoch;
        state.scope = scope;
        state.epoch = monotonicEpoch;
        state.loadedAtMs = Date.now();
        state.inFlight = null;
        state.mutationGeneration += 1;
        return nextEpoch;
      }
    } catch (error) {
      if (isPrismaErrorCode(error, "P2002") && attempt < MAX_CAS_ATTEMPTS - 1) {
        continue;
      }
      throw error;
    }
  }

  throw new UiSessionEpochUnavailableError("Could not update Web UI session epoch due to conflict");
}

export function resetUiSessionEpochCacheForTest(): void {
  const state = getEpochState();
  state.scope = null;
  state.epoch = null;
  state.loadedAtMs = 0;
  state.mutationGeneration += 1;
  state.inFlight = null;
}
