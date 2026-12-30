import { FetchBudgetError } from "@/lib/fetch-retry";
import { describeError, logger } from "@/lib/logger";
import type { LanguagePolicy } from "@/lib/language-policy";
import { selectLanguageVariants } from "@/lib/language-editions";
import { selectRenditions, type QualityPreference } from "@/lib/rendition-quality";
import type { RequestBudgetLike } from "@/types/budget";
import type { ApiResultItem, MatchedEpisodeInfo } from "@/types";
import {
  createIsolatedItemBudget,
  DEFAULT_BATCH_CONCURRENCY,
  EnrichmentTimeoutError,
  getModuleEnrichmentSemaphore,
  isParentBudgetExhausted,
  withFirewallTimeout,
} from "./batch-enrichment-control";
import {
  buildExpandedPersistenceEntries,
  primaryItemUrl,
  resolveWarmMultiSlotItems,
} from "./enrichment-renditions";
import {
  getStoredEnrichments,
  isInNegativeCooldown,
  markNegativeCooldown,
  saveStoredEnrichment,
  urlIdentityHash,
} from "./enrichment-store";
import { applyLiveFacts, applyStoredFacts, isStoredEnrichmentSettled } from "./facts-hydration";
import { isUnavailableEnrichmentStatus } from "./fsk-window";
import { genericSource } from "./generic";
import { sourceModules } from "./modules";
import {
  DEFAULT_HTTP_ENRICHMENT_PROFILE,
  type SourceEnrichmentContext,
  type SourceModule,
} from "./types";

async function persistExpandedRenditions(
  moduleId: SourceModule["id"],
  url: string,
  expanded: ApiResultItem[],
  originalItem?: ApiResultItem,
  unavailableStatus: "unavailable" | "fsk_time_gated" = "unavailable"
): Promise<ApiResultItem[]> {
  if (expanded.length === 0) {
    const unavailable = {
      sourceModule: moduleId,
      audioLanguage: null,
      originalVersion: false,
      audioDescription: false,
      signLanguage: false,
      clearSpeech: false,
      status: unavailableStatus,
    };
    const slots = [
      originalItem?.url_video_hd,
      originalItem?.url_video,
      originalItem?.url_video_low,
    ].filter((u): u is string => Boolean(u));
    const ttlOverride = unavailableStatus === "fsk_time_gated" ? undefined : 900;
    for (const targetUrl of new Set(slots.length > 0 ? slots : [url])) {
      await saveStoredEnrichment(targetUrl, unavailable, ttlOverride);
    }
    return [];
  }
  for (const entry of buildExpandedPersistenceEntries(moduleId, expanded, originalItem)) {
    await saveStoredEnrichment(entry.url, entry.facts);
  }
  return expanded;
}

async function runModuleEnrichment(
  item: ApiResultItem,
  url: string,
  mod: SourceModule,
  ctx: SourceEnrichmentContext
): Promise<ApiResultItem[]> {
  if (mod.enrichRenditions) {
    let unavailableStatus: "unavailable" | "fsk_time_gated" = "unavailable";
    const expanded = await mod.enrichRenditions(item, {
      ...ctx,
      onUnavailableReason: (status) => {
        unavailableStatus = status;
      },
    });
    if (expanded !== null) {
      return persistExpandedRenditions(mod.id, url, expanded, item, unavailableStatus);
    }
  } else {
    const facts = await mod.enrich(item, ctx);
    if (facts) {
      await saveStoredEnrichment(url, facts);
      if (facts.resolvedUrl && urlIdentityHash(facts.resolvedUrl) !== urlIdentityHash(url)) {
        await saveStoredEnrichment(facts.resolvedUrl, { ...facts, resolvedUrl: undefined });
      }
      return isUnavailableEnrichmentStatus(facts.status) ? [] : [applyLiveFacts(item, facts)];
    }
  }
  if (!mod.enrichmentProfile.fallbackToGeneric) return [item];
  const fallbackFacts = await genericSource.enrich(item, ctx);
  if (!fallbackFacts) return [item];
  const taggedFacts = { ...fallbackFacts, fallbackFrom: mod.id };
  await saveStoredEnrichment(url, taggedFacts);
  return [applyLiveFacts(item, taggedFacts)];
}

async function tryGenericFallback(
  item: ApiResultItem,
  url: string,
  sourceModule: SourceModule["id"],
  budget: RequestBudgetLike | undefined,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<ApiResultItem[] | null> {
  const scoped = createIsolatedItemBudget(budget, 4, timeoutMs);
  if (!scoped) return null;
  try {
    const facts = await withFirewallTimeout(
      (s) =>
        genericSource.enrich(item, {
          budget: scoped.budget,
          signal: s,
          timeoutMs: scoped.timeoutMs,
        }),
      scoped.timeoutMs,
      signal
    );
    if (!facts) return null;
    const taggedFacts = { ...facts, fallbackFrom: sourceModule };
    await saveStoredEnrichment(url, taggedFacts);
    return [applyLiveFacts(item, taggedFacts)];
  } catch {
    return null;
  }
}

type BatchEnrichmentOptions = {
  concurrency?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  modules?: readonly SourceModule[];
};

type EnrichmentQueueEntry = {
  item: ApiResultItem;
  url: string;
  hash: string;
  mod: SourceModule;
};

async function enrichQueueEntry(
  { item, url, hash, mod }: EnrichmentQueueEntry,
  budget: RequestBudgetLike | undefined,
  options: BatchEnrichmentOptions | undefined
): Promise<ApiResultItem[]> {
  const profile = mod.enrichmentProfile;
  const moduleSemaphore = getModuleEnrichmentSemaphore(mod.id, profile.maxConcurrency);
  if (
    options?.signal?.aborted ||
    isParentBudgetExhausted(budget) ||
    (moduleSemaphore && !(await moduleSemaphore.acquire(options?.signal, budget?.deadlineAt)))
  ) {
    return [item];
  }
  try {
    const reqMs =
      options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
        ? options.timeoutMs
        : profile.timeoutMs;
    const scoped = options?.signal?.aborted ? null : createIsolatedItemBudget(budget, 12, reqMs);
    if (!scoped) return [item];
    try {
      return await withFirewallTimeout(
        (signal) =>
          runModuleEnrichment(item, url, mod, {
            budget: scoped.budget,
            signal,
            timeoutMs: scoped.timeoutMs,
          }),
        scoped.timeoutMs,
        options?.signal
      );
    } catch (error) {
      const isTimeoutLike =
        error instanceof EnrichmentTimeoutError || error instanceof FetchBudgetError;
      const parentDepleted =
        isTimeoutLike && (scoped.clippedByParent || isParentBudgetExhausted(budget));
      if (options?.signal?.aborted || parentDepleted) return [item];
      const videoId = item.sourceRef?.videoId;
      // Deterministic YouTube confirmation rejections (unconfirmed language/rendition/DRM)
      // are persisted as bounded negative cache rows (1h TTL + 30m memory cooldown) and logged
      // at debug level so periodic inventory warmups do not spam identical warnings every 15m.
      if (
        mod.id === "youtube" &&
        error instanceof Error &&
        error.name === "YoutubeResolutionError"
      ) {
        if (hash) markNegativeCooldown(hash, 30 * 60_000);
        if (url) {
          await saveStoredEnrichment(
            url,
            {
              sourceModule: "youtube",
              audioLanguage: null,
              originalVersion: false,
              audioDescription: false,
              signLanguage: false,
              clearSpeech: false,
              status: "unavailable",
            },
            3_600
          ).catch(() => {});
        }
        logger.debug("Sources", "YouTube media unconfirmed during enrichment", {
          sourceModule: mod.id,
          ...(videoId ? { videoId } : {}),
          ...describeError(error),
        });
        return [item];
      }
      if (hash) markNegativeCooldown(hash);
      logger.warn("Sources", "Isolated source enrichment failure", {
        sourceModule: mod.id,
        ...(videoId ? { videoId } : {}),
        ...describeError(error),
      });
      // Never compound a primary source timeout/budget exhaustion with a second timeout in genericSource.
      if (!profile.fallbackToGeneric || isTimeoutLike) return [item];
      const fallback = await tryGenericFallback(
        item,
        url,
        mod.id,
        budget,
        options?.timeoutMs ?? DEFAULT_HTTP_ENRICHMENT_PROFILE.timeoutMs,
        options?.signal
      );
      return fallback ?? [item];
    }
  } finally {
    moduleSemaphore?.release();
  }
}

/**
 * Error-firewalled parallel batch enrichment backed by persistent SourceEnrichment.
 * - Reads warm DB rows first (survives restarts with 0 external calls).
 * - Runs at bounded concurrency (default 5) with source-aware defaults: 4s for HTTP modules
 *   and 10s (strictly bounded by parentBudget.deadlineAt) behind a max-2 subprocess semaphore
 *   for YouTube (`mod.id === "youtube"`).
 * - Isolates every failing/slow item: logs redacted error, sets short negative cooldown,
 *   and leaves the item neutral without ever breaking other items or throwing HTTP 503.
 * - Exhausted/clipped parent budgets and caller aborts stay neutral without negative cooldown.
 */
export async function enrichSourceAudio(
  items: ApiResultItem[],
  budget?: RequestBudgetLike,
  options?: BatchEnrichmentOptions
): Promise<Map<ApiResultItem, ApiResultItem[]>> {
  const output = new Map<ApiResultItem, ApiResultItem[]>();
  if (items.length === 0) return output;

  const activeModules = options?.modules ?? sourceModules;
  const concurrency = Math.max(1, Math.min(8, options?.concurrency ?? DEFAULT_BATCH_CONCURRENCY));

  const renditionSlots = ["url_video_hd", "url_video", "url_video_low"] as const;
  const primaryUrls = items.map(primaryItemUrl);
  const storedByHash = await getStoredEnrichments(
    items.flatMap((item, idx) => {
      const slots = renditionSlots.map((slot) => item[slot]).filter(Boolean);
      return slots.length > 0 ? slots : primaryUrls[idx] ? [primaryUrls[idx]] : [];
    })
  );

  const queue: EnrichmentQueueEntry[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const url = primaryUrls[i];
    const hash = url ? urlIdentityHash(url) : "";
    const mod = activeModules.find((candidate) => candidate.matches(item)) ?? genericSource;
    const activeSlots = renditionSlots.filter((slot) => Boolean(item[slot]));

    // Multi-rendition items (e.g. ARTE/ARD rows carrying separate DE and FR slots) must preserve
    // per-slot separation on warm DB cache hits so non-German slots are never relabelled German.
    if (mod.enrichRenditions && new Set(activeSlots.map((slot) => item[slot])).size > 1) {
      const warm = resolveWarmMultiSlotItems(item, activeSlots, mod.id, storedByHash);
      if (warm !== null) {
        output.set(item, warm);
        continue;
      }
    } else {
      const cached = hash ? storedByHash.get(hash) : undefined;
      if (isUnavailableEnrichmentStatus(cached?.status)) {
        output.set(item, []);
        continue;
      }
      if (cached?.status === "ok" && isStoredEnrichmentSettled(item, cached, url)) {
        output.set(item, [applyStoredFacts(item, cached, url)]);
        continue;
      }
    }
    if (!url || (hash && isInNegativeCooldown(hash))) {
      output.set(item, [item]);
      continue;
    }
    queue.push({ item, url, hash, mod });
  }

  let cursor = 0;
  const runWorker = async () => {
    while (cursor < queue.length) {
      const entry = queue[cursor++];
      if (entry) output.set(entry.item, await enrichQueueEntry(entry, budget, options));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, runWorker));
  return output;
}

/** Enrich candidate items for TV matching and apply the configured language policy. */
export async function enrichTvCandidates(
  items: ApiResultItem[],
  budget: RequestBudgetLike,
  policy: LanguagePolicy
): Promise<ApiResultItem[]> {
  const enriched = await enrichSourceAudio(items, budget);
  return selectLanguageVariants(
    items.flatMap((item) => enriched.get(item) ?? [item]),
    policy
  );
}

/** Enrich matched TV episodes and filter by language policy + eligible renditions. */
export async function enrichTvMatches(
  matches: MatchedEpisodeInfo[],
  budget: RequestBudgetLike,
  policy: LanguagePolicy,
  quality: QualityPreference
): Promise<MatchedEpisodeInfo[]> {
  const enrichedMap = await enrichSourceAudio([...new Set(matches.map((m) => m.item))], budget);
  return matches.flatMap((match) =>
    selectLanguageVariants(enrichedMap.get(match.item) ?? [match.item], policy)
      .filter((candidate) => selectRenditions(candidate, quality).length > 0)
      .map((item) => ({ ...match, item }))
  );
}
