import { HttpRequestBudget } from "@/lib/fetch-retry";
import { describeError, logger } from "@/lib/logger";
import {
  getWebhookConfig,
  notifyExpiringSoonItems,
  type ExpiringNotificationItem,
} from "@/lib/notifications";
import { getSetting } from "@/lib/settings";
import { writesEnabled } from "@/lib/write-gate";
import { getCatalogueStore } from "@/catalogue/store";
import type { CatalogueStore } from "@/catalogue/types";
import { computeInventoryAvailability } from "@/orchestration/availability";
import { enrichSourceAudio, resolveSourceWarmupLane } from "@/sources/registry";
import type { ApiResultItem } from "@/types";

// Mediathek omits timeoutMs so batch-enrichment honors per-module timeouts (8s ZDF vs 4s others).
// 3 items at concurrency 3 keeps 1 wave <= 8s inside the 15s HttpRequestBudget ceiling.
const CHUNK_PROFILES: Record<
  "mediathek" | "youtube",
  {
    chunkSize: number;
    concurrency: number;
    timeoutMs?: number;
    budgetAttempts: number;
    budgetMs: number;
  }
> = {
  mediathek: { chunkSize: 3, concurrency: 3, budgetAttempts: 24, budgetMs: 15_000 },
  youtube: { chunkSize: 2, concurrency: 2, timeoutMs: 10_000, budgetAttempts: 8, budgetMs: 15_000 },
};

function hasEnrichedFacts(item: ApiResultItem, variants: ApiResultItem[] | undefined): boolean {
  return Boolean(
    variants?.some(
      (v) =>
        v !== item &&
        Boolean(
          v.audioLanguage ||
          v.sourceVideoDimensions?.length ||
          v.audioDescription ||
          v.originalVersion ||
          v.signLanguage ||
          v.clearSpeech
        )
    )
  );
}

/**
 * Partition pending items into Mediathek HTTP and YouTube subprocess lanes and process each lane
 * in fresh bounded chunks so slow yt-dlp subprocesses never starve Mediathek HTTP items.
 */
export async function enrichItemsInPartitionedChunks(
  items: ApiResultItem[],
  signal?: AbortSignal
): Promise<{ processed: number; enriched: number }> {
  const mediathekItems: ApiResultItem[] = [];
  const youtubeItems: ApiResultItem[] = [];
  for (const item of items) {
    if (resolveSourceWarmupLane(item) === "subprocess") youtubeItems.push(item);
    else mediathekItems.push(item);
  }

  let processed = 0;
  let enriched = 0;
  const lanes = [
    { laneItems: mediathekItems, profile: CHUNK_PROFILES.mediathek },
    { laneItems: youtubeItems, profile: CHUNK_PROFILES.youtube },
  ];

  for (const { laneItems, profile } of lanes) {
    for (let i = 0; i < laneItems.length; i += profile.chunkSize) {
      if (signal?.aborted) return { processed, enriched };
      const chunk = laneItems.slice(i, i + profile.chunkSize);
      const resultMap = await enrichSourceAudio(
        chunk,
        new HttpRequestBudget(profile.budgetAttempts, profile.budgetMs),
        {
          concurrency: profile.concurrency,
          ...(profile.timeoutMs !== undefined ? { timeoutMs: profile.timeoutMs } : {}),
          signal,
        }
      );
      processed += chunk.length;
      for (const item of chunk) {
        if (hasEnrichedFacts(item, resultMap.get(item))) enriched++;
      }
    }
  }
  return { processed, enriched };
}

/**
 * Check monitored missing inventory items expiring soon and dispatch deduplicated webhooks.
 * Runs on its own periodic interval trigger decoupled from warmup side effects.
 */
export async function dispatchExpiringSoonNotifications(store?: CatalogueStore): Promise<void> {
  try {
    if (!writesEnabled()) return;
    const enabled = (await getSetting("notifications.onExpiringSoon")) === "true";
    if (!enabled) return;
    const webhook = await getWebhookConfig();
    if (webhook.state !== "enabled") return;

    const effectiveStore = store ?? getCatalogueStore();
    const rawDays = Number((await getSetting("notifications.expiringDays")) ?? "3");
    const expiringWithinDays =
      Number.isInteger(rawDays) && rawDays >= 1 && rawDays <= 14 ? rawDays : 3;
    const now = new Date();
    const nowMs = now.getTime();
    const availability = await computeInventoryAvailability({
      store: effectiveStore,
      availability: "available",
      expiringWithinDays,
      now,
    });

    const items: ExpiringNotificationItem[] = [];
    const pushExpiring = (
      dedupKey: string,
      title: string,
      mediaType: "series" | "movie",
      availableUntil: string | null
    ) => {
      if (!availableUntil) return;
      const remainingDays = Math.max(
        1,
        Math.ceil((Date.parse(availableUntil) - nowMs) / 86_400_000)
      );
      items.push({ dedupKey, title, mediaType, availableUntil, remainingDays });
    };
    for (const s of availability.series)
      pushExpiring(`series:${s.tvdbId}`, s.title, "series", s.earliestAvailableUntil);
    for (const m of availability.movies)
      pushExpiring(`movie:${m.tmdbId}`, m.title, "movie", m.earliestAvailableUntil);
    if (items.length > 0) await notifyExpiringSoonItems(items, { nowMs });
  } catch (error) {
    logger.warn("EnrichmentWorker", "Expiry notification dispatch failed", {
      ...describeError(error),
    });
  }
}
