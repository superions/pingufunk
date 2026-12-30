import { getDatabaseCacheScope } from "./database-identity";
import { createProcessSingleton } from "./process-singleton";
import { writesEnabled } from "./write-gate";

const UI_SESSION_EPOCH_KEY = "internal.uiSessionEpoch.v1";

const EPOCH_CACHE_TTL_MS = 5_000;

export interface UiSessionRevocationStore {
  readEpoch(): Promise<number>;
  incrementEpoch(localFloor: number): Promise<number>;
}

interface EpochCacheState {
  databaseScope: string;
  epoch: number;
  loaded: boolean;
  expiresAtMs: number;
  testStore: UiSessionRevocationStore | null;
}

function getEpochState(): EpochCacheState {
  const currentScope = getDatabaseCacheScope();
  const state = createProcessSingleton<EpochCacheState>("auth.uiSessionEpoch", () => ({
    databaseScope: currentScope,
    epoch: 0,
    loaded: false,
    expiresAtMs: 0,
    testStore: null,
  }));
  if (state.databaseScope !== currentScope) {
    state.databaseScope = currentScope;
    state.epoch = 0;
    state.loaded = false;
    state.expiresAtMs = 0;
  }
  return state;
}

function parseStoredEpoch(raw: string | null | undefined): number {
  if (!raw || !/^\d{1,12}$/.test(raw.trim())) return 0;
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

const prismaEpochStore: UiSessionRevocationStore = {
  async readEpoch(): Promise<number> {
    const { prisma } = await import("@/lib/db");
    const row = await prisma.config.findUnique({
      where: { key: UI_SESSION_EPOCH_KEY },
      select: { value: true },
    });
    return parseStoredEpoch(row?.value);
  },
  async incrementEpoch(localFloor: number): Promise<number> {
    const { writeTransaction } = await import("@/lib/db");
    return writeTransaction(async (tx) => {
      const existing = await tx.config.findUnique({
        where: { key: UI_SESSION_EPOCH_KEY },
        select: { value: true },
      });
      const current = parseStoredEpoch(existing?.value);
      const next = Math.max(current, localFloor) + 1;
      await tx.config.upsert({
        where: { key: UI_SESSION_EPOCH_KEY },
        create: { key: UI_SESSION_EPOCH_KEY, value: String(next) },
        update: { value: String(next) },
      });
      return next;
    });
  },
};

/**
 * Read the current minimum valid Web-UI session epoch from `Config["internal.uiSessionEpoch.v1"]`
 * with a short process-local cache scoped to the active database identity.
 * Throws if the backing store is unreachable so callers can fail closed.
 */
export async function getUiSessionEpoch(nowMs = Date.now()): Promise<number> {
  const state = getEpochState();
  if (state.loaded && nowMs < state.expiresAtMs) {
    return state.epoch;
  }
  const store = state.testStore ?? prismaEpochStore;
  const stored = await store.readEpoch();
  const effective = Math.max(stored, state.epoch);
  state.epoch = effective;
  state.loaded = true;
  state.expiresAtMs = nowMs + EPOCH_CACHE_TTL_MS;
  return effective;
}

/**
 * Revoke all existing Web-UI session cookies by incrementing `Config["internal.uiSessionEpoch.v1"]`.
 * Respects `PINGUFUNK_WRITES_ENABLED=0` by skipping DB writes and reporting `persisted: false`.
 */
export async function revokeUiSessions(
  nowMs = Date.now()
): Promise<{ readonly persisted: boolean; readonly epoch: number }> {
  const state = getEpochState();
  if (!writesEnabled()) {
    const epoch = state.loaded ? state.epoch : await getUiSessionEpoch(nowMs);
    return { persisted: false, epoch };
  }
  const store = state.testStore ?? prismaEpochStore;
  const next = await store.incrementEpoch(state.epoch);
  state.epoch = next;
  state.loaded = true;
  state.expiresAtMs = nowMs + EPOCH_CACHE_TTL_MS;
  return { persisted: true, epoch: next };
}

export function clearUiSessionEpochCache(): void {
  const state = getEpochState();
  state.epoch = 0;
  state.loaded = false;
  state.expiresAtMs = 0;
}

/** Pure in-memory revocation store for DB-free unit tests (`ui-auth.test.ts`, `proxy.test.ts`). */
export function createInMemoryUiSessionRevocationStore(initialEpoch = 0): UiSessionRevocationStore {
  let epoch = initialEpoch;
  return {
    async readEpoch() {
      return epoch;
    },
    async incrementEpoch(localFloor: number) {
      epoch = Math.max(epoch, localFloor) + 1;
      return epoch;
    },
  };
}

export function setUiSessionRevocationStoreForTests(store: UiSessionRevocationStore | null): void {
  const state = getEpochState();
  state.testStore = store;
  state.epoch = 0;
  state.loaded = false;
  state.expiresAtMs = 0;
}
