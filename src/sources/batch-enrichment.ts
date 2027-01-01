import { FetchBudgetError, HttpRequestBudget } from "@/lib/fetch-retry";
import { describeError, logger } from "@/lib/logger";
import { createProcessSingleton } from "@/lib/process-singleton";
import type { LanguagePolicy } from "@/lib/language-policy";
import { selectLanguageVariants } from "@/lib/language-editions";
import { selectRenditions, type QualityPreference } from "@/lib/rendition-quality";
import type { RequestBudgetLike } from "@/types/budget";
import type { ApiResultItem, MatchedEpisodeInfo } from "@/types";
import { sourceModules } from "./modules";
import { genericSource } from "./generic";
import {
  buildExpandedPersistenceEntries,
  primaryItemUrl,
  resolveWarmMultiSlotItems,
} from "./enrichment-renditions";
import { applyLiveFacts, applyStoredFacts, isStoredEnrichmentSettled } from "./facts-hydration";
import {
  getStoredEnrichments,
  isInNegativeCooldown,
  markNegativeCooldown,
  saveStoredEnrichment,
  urlIdentityHash,
} from "./enrichment-store";
import {
  DEFAULT_HTTP_ENRICHMENT_PROFILE,
  type SourceEnrichmentContext,
  type SourceFacts,
  type SourceModule,
} from "./types";

const DEFAULT_BATCH_CONCURRENCY = 5;

type ModuleSemaphore = {
  acquire(signal?: AbortSignal, deadlineAt?: number): Promise<boolean>;
  release(): void;
};

function createModuleSemaphore(limit: number): ModuleSemaphore {
  let active = 0;
  const waiters: Array<(acquired: boolean) => void> = [];
  return {
    acquire(signal?: AbortSignal, deadlineAt?: number): Promise<boolean> {
      if (signal?.aborted || (deadlineAt !== undefined && Date.now() >= deadlineAt)) {
        return Promise.resolve(false);
      }
      if (active < limit) {
        active++;
        return Promise.resolve(true);
      }
      return new Promise<boolean>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const waiter = (acquired: boolean) => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener("abort", onCancel);
          resolve(acquired);
        };
        const onCancel = () => {
          const idx = waiters.indexOf(waiter);
          if (idx !== -1) waiters.splice(idx, 1);
          waiter(false);
        };
        waiters.push(waiter);
        signal?.addEventListener("abort", onCancel, { once: true });
        if (deadlineAt !== undefined) {
          timer = setTimeout(onCancel, Math.max(1, deadlineAt - Date.now()));
        }
      });
    },
    release(): void {
      const next = waiters.shift();
      if (next) next(true);
      else active = Math.max(0, active - 1);
    },
  };
}

/** Process-wide FIFO semaphore per source module capability cap across Next.js server chunks. */
function getModuleEnrichmentSemaphore(
  moduleId: string,
  maxConcurrency: number
): ModuleSemaphore | null {
  const limit = Math.max(1, Math.trunc(maxConcurrency));
  if (limit >= DEFAULT_BATCH_CONCURRENCY) return null;
  const registry = createProcessSingleton(
    "sources.enrichmentSemaphores",
    () => new Map<string, ModuleSemaphore>()
  );
  const key = `${moduleId}:${limit}`;
  let semaphore = registry.get(key);
  if (!semaphore) {
    semaphore = createModuleSemaphore(limit);
    registry.set(key, semaphore);
  }
  return semaphore;
}

class EnrichmentTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Source enrichment timeout after ${timeoutMs}ms`);
    this.name = "EnrichmentTimeoutError";
  }
}

function isParentBudgetExhausted(budget: RequestBudgetLike | undefined): boolean {
  return budget !== undefined && (budget.remainingAttempts <= 0 || Date.now() >= budget.deadlineAt);
}

/** Derive an isolated per-item HttpRequestBudget capped by parent deadline, or `null` if depleted. */
function createIsolatedItemBudget(
  parentBudget: RequestBudgetLike | undefined,
  attempts: number,
  timeoutMs: number
) {
  if (isParentBudgetExhausted(parentBudget)) return null;
  const reqMs = Number.isFinite(timeoutMs)
    ? Math.max(1, Math.min(Math.trunc(timeoutMs), 15_000))
    : DEFAULT_HTTP_ENRICHMENT_PROFILE.timeoutMs;
  const remMs = parentBudget ? parentBudget.deadlineAt - Date.now() : reqMs;
  if (remMs <= 0) return null;
  const effectiveTimeoutMs = Math.max(1, Math.min(reqMs, Math.trunc(remMs)));
  return {
    budget: new HttpRequestBudget(attempts, effectiveTimeoutMs),
    timeoutMs: effectiveTimeoutMs,
    clippedByParent: parentBudget !== undefined && remMs < reqMs,
  };
}

async function withFirewallTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal
): Promise<T> {
  if (parentSignal?.aborted) {
    throw parentSignal.reason ?? new Error("Source enrichment aborted");
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let opPromise: Promise<T> | undefined;

  const guardPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(parentSignal?.reason ?? new Error("Source enrichment aborted"));
      controller.abort();
    };
    parentSignal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      // Reject before aborting so EnrichmentTimeoutError deterministically wins the race.
      reject(new EnrichmentTimeoutError(timeoutMs));
      controller.abort();
    }, timeoutMs);
  });
  void guardPromise.catch(() => undefined);

  try {
    opPromise = operation(controller.signal);
    return await Promise.race([opPromise, guardPromise]);
  } finally {
    clearTimeout(timer);
    if (onAbort) parentSignal?.removeEventListener("abort", onAbort);
    void opPromise?.catch(() => undefined);
  }
}

function unavailableTtlSeconds(facts?: SourceFacts): number {
  if (facts?.extraJson) {
    try {
      const parsed = JSON.parse(facts.extraJson) as {
        unavailableReason?: unknown;
        fskWindowOpensAt?: unknown;
      };
      if (
        parsed.unavailableReason === "fsk_time_window" &&
        typeof parsed.fskWindowOpensAt === "number" &&
        Number.isFinite(parsed.fskWindowOpensAt)
      ) {
        const remaining = Math.floor(parsed.fskWindowOpensAt - Date.now() / 1000);
        if (remaining > 0) return Math.min(900, Math.max(60, remaining));
      }
    } catch {
      /* Ignore malformed extraJson and keep default unavailable TTL. */
    }
  }
  return 900;
}

async function persistExpandedRenditions(
  moduleId: SourceModule["id"],
  url: string,
  expanded: ApiResultItem[],
  originalItem?: ApiResultItem,
  unavailableFacts?: SourceFacts
): Promise<ApiResultItem[]> {
  if (expanded.length === 0) {
    const unavailable: SourceFacts = unavailableFacts ?? {
      sourceModule: moduleId,
      audioLanguage: null,
      originalVersion: false,
      audioDescription: false,
      signLanguage: false,
      clearSpeech: false,
      status: "unavailable" as const,
    };
    const ttl = unavailableTtlSeconds(unavailableFacts);
    const slots = [
      originalItem?.url_video_hd,
      originalItem?.url_video,
      originalItem?.url_video_low,
    ].filter((u): u is string => Boolean(u));
    for (const targetUrl of new Set(slots.length > 0 ? slots : [url])) {
      await saveStoredEnrichment(targetUrl, unavailable, ttl);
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
    let unavailableFacts: SourceFacts | undefined;
    const expanded = await mod.enrichRenditions(item, {
      ...ctx,
      onUnavailableFacts: (facts) => {
        unavailableFacts = facts;
      },
    });
    if (expanded !== null) {
      return persistExpandedRenditions(mod.id, url, expanded, item, unavailableFacts);
    }
  } else {
    const facts = await mod.enrich(item, ctx);
    if (facts) {
      await saveStoredEnrichment(
        url,
        facts,
        facts.status === "unavailable" ? unavailableTtlSeconds(facts) : undefined
      );
      if (facts.resolvedUrl && urlIdentityHash(facts.resolvedUrl) !== urlIdentityHash(url)) {
        await saveStoredEnrichment(facts.resolvedUrl, { ...facts, resolvedUrl: undefined });
      }
      return facts.status === "unavailable" ? [] : [applyLiveFacts(item, facts)];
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
      if (cached?.status === "unavailable") {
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
