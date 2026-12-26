import { prisma } from "./db";
import { createProcessSingleton } from "./process-singleton";

const SENT_DEDUP_CONFIG_KEY = "internal.notifications.sent";
const SENT_DEDUP_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const SENT_DEDUP_MAX_ENTRIES = 500;

function parseSentMap(raw: string | null | undefined, nowMs: number): Record<string, number> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        typeof value === "number" &&
        Number.isFinite(value) &&
        nowMs - value < SENT_DEDUP_RETENTION_MS
      ) {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function trimSentMap(entries: Record<string, number>): Record<string, number> {
  const pairs = Object.entries(entries);
  if (pairs.length <= SENT_DEDUP_MAX_ENTRIES) return entries;
  pairs.sort((a, b) => b[1] - a[1]);
  return Object.fromEntries(pairs.slice(0, SENT_DEDUP_MAX_ENTRIES));
}

const dedupState = createProcessSingleton("notifications.sentWriteChain", () => ({
  writeChain: Promise.resolve(),
}));

export async function loadSentNotificationMap(nowMs: number): Promise<Record<string, number>> {
  const row = await prisma.config.findUnique({
    where: { key: SENT_DEDUP_CONFIG_KEY },
    select: { value: true },
  });
  return parseSentMap(row?.value, nowMs);
}

/**
 * Serialize read-merge-upsert on `Config["internal.notifications.sent"]` to prevent
 * lost updates when concurrent alerts (e.g. Sonarr + Radarr sync failures) complete together.
 */
export async function mergeSentNotificationKeys(
  additions: Record<string, number>,
  nowMs: number
): Promise<void> {
  const run = dedupState.writeChain.then(async () => {
    const latest = await loadSentNotificationMap(nowMs);
    const serialized = JSON.stringify(trimSentMap({ ...latest, ...additions }));
    await prisma.config.upsert({
      where: { key: SENT_DEDUP_CONFIG_KEY },
      update: { value: serialized },
      create: { key: SENT_DEDUP_CONFIG_KEY, value: serialized },
    });
  });
  dedupState.writeChain = run.catch(() => {});
  await run;
}
