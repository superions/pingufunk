import { FetchBudgetError, HttpRequestBudget } from "@/lib/fetch-retry";
import { describeError, logger } from "@/lib/logger";
import type { LanguagePolicy } from "@/lib/language-policy";
import { selectLanguageVariants } from "@/lib/language-editions";
import { selectRenditions, type QualityPreference } from "@/lib/rendition-quality";
import type { ApiResultItem, MatchedEpisodeInfo } from "@/types";
import { sourceModules } from "./modules";
import { genericSource } from "./generic";
import { applyLiveFacts, applyStoredFacts, isVerifiedYoutubeHydration } from "./facts-hydration";
import {
  getStoredEnrichments,
  isInNegativeCooldown,
  markNegativeCooldown,
  saveStoredEnrichment,
  urlIdentityHash,
} from "./enrichment-store";
import type { SourceEnrichmentContext, SourceModule } from "./types";

const DEFAULT_BATCH_CONCURRENCY = 5;
const DEFAULT_HTTP_ITEM_TIMEOUT_MS = 4_000;
const DEFAULT_YOUTUBE_ITEM_TIMEOUT_MS = 10_000;
const MAX_CONCURRENT_YOUTUBE_ENRICHMENTS = 2;

const YT_SEMAPHORE_KEY = Symbol.for("pingufunk.youtube-enrichment-semaphore.v1");
type SubprocessSemaphore = {
  acquire(signal?: AbortSignal, deadlineAt?: number): Promise<boolean>;
  release(): void;
};
const processState = globalThis as typeof globalThis & { [YT_SEMAPHORE_KEY]?: SubprocessSemaphore };

/** Process-wide FIFO semaphore capping concurrent yt-dlp subprocesses across Next.js server chunks. */
function getYoutubeEnrichmentSemaphore(): SubprocessSemaphore {
  return (processState[YT_SEMAPHORE_KEY] ??= (() => {
    let active = 0;
    const waiters: Array<(acquired: boolean) => void> = [];
    return {
      acquire(signal?: AbortSignal, deadlineAt?: number): Promise<boolean> {
        if (signal?.aborted || (deadlineAt !== undefined && Date.now() >= deadlineAt)) {
          return Promise.resolve(false);
        }
        if (active < MAX_CONCURRENT_YOUTUBE_ENRICHMENTS) {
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
  })());
}

function primaryItemUrl(item: ApiResultItem): string {
  return item.url_video_hd || item.url_video || item.url_video_low || item.url_website || "";
}

class EnrichmentTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Source enrichment timeout after ${timeoutMs}ms`);
    this.name = "EnrichmentTimeoutError";
  }
}

function isParentBudgetExhausted(budget: HttpRequestBudget | undefined): boolean {
  return budget !== undefined && (budget.remainingAttempts <= 0 || Date.now() >= budget.deadlineAt);
}

/** Derive an isolated per-item HttpRequestBudget capped by parent deadline, or `null` if depleted. */
function createIsolatedItemBudget(
  parentBudget: HttpRequestBudget | undefined,
  attempts: number,
  timeoutMs: number
) {
  if (isParentBudgetExhausted(parentBudget)) return null;
  const reqMs = Number.isFinite(timeoutMs)
    ? Math.max(1, Math.min(Math.trunc(timeoutMs), 15_000))
    : DEFAULT_HTTP_ITEM_TIMEOUT_MS;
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

async function persistExpandedRenditions(
  moduleId: SourceModule["id"],
  url: string,
  expanded: ApiResultItem[]
): Promise<ApiResultItem[]> {
  if (expanded.length === 0) {
    await saveStoredEnrichment(
      url,
      {
        sourceModule: moduleId,
        audioLanguage: null,
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        status: "unavailable",
      },
      900
    );
    return [];
  }
  for (const row of expanded) {
    const dim = row.sourceVideoDimensions?.[0];
    const avail = row.sourceAvailability;
    const availableUntil =
      avail?.state === "declared_rights" && avail.endsAt !== null
        ? new Date(avail.endsAt * 1000)
        : null;
    await saveStoredEnrichment(primaryItemUrl(row), {
      sourceModule: moduleId,
      audioLanguage: row.audioLanguage ?? null,
      subtitleLanguage: row.subtitleLanguage ?? null,
      subtitleLanguages: row.subtitleLanguages,
      subtitleTracks: row.sourceSubtitleTracks,
      audioTracks: row.sourceAudioTracks,
      originalVersion: row.originalVersion ?? false,
      audioDescription: row.audioDescription ?? false,
      signLanguage: row.signLanguage ?? false,
      clearSpeech: row.clearSpeech ?? false,
      width: dim?.width ?? null,
      height: dim?.height ?? null,
      availableUntil,
      ...(typeof row.bandwidthBps === "number" && row.bandwidthBps > 0
        ? { extraJson: JSON.stringify({ bandwidthBps: row.bandwidthBps }) }
        : {}),
      status: "ok",
    });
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
    const expanded = await mod.enrichRenditions(item, ctx);
    if (expanded !== null) return persistExpandedRenditions(mod.id, url, expanded);
  } else {
    const facts = await mod.enrich(item, ctx);
    if (facts) {
      await saveStoredEnrichment(url, facts);
      return facts.status === "unavailable" ? [] : [applyLiveFacts(item, facts)];
    }
  }
  if (mod.id === "generic" || mod.id === "youtube") return [item];
  const fallbackFacts = await genericSource.enrich(item, ctx);
  if (!fallbackFacts) return [item];
  await saveStoredEnrichment(url, fallbackFacts);
  return [applyLiveFacts(item, fallbackFacts)];
}

async function tryGenericFallback(
  item: ApiResultItem,
  url: string,
  budget: HttpRequestBudget | undefined,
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
    await saveStoredEnrichment(url, facts);
    return [applyLiveFacts(item, facts)];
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
  budget: HttpRequestBudget | undefined,
  options: BatchEnrichmentOptions | undefined
): Promise<ApiResultItem[]> {
  const needsYoutubePermit = mod.id === "youtube";
  const youtubeSemaphore = needsYoutubePermit ? getYoutubeEnrichmentSemaphore() : null;
  if (
    options?.signal?.aborted ||
    isParentBudgetExhausted(budget) ||
    (youtubeSemaphore && !(await youtubeSemaphore.acquire(options?.signal, budget?.deadlineAt)))
  ) {
    return [item];
  }
  try {
    const defaultTimeoutMs =
      mod.id === "youtube" ? DEFAULT_YOUTUBE_ITEM_TIMEOUT_MS : DEFAULT_HTTP_ITEM_TIMEOUT_MS;
    const reqMs =
      options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
        ? options.timeoutMs
        : defaultTimeoutMs;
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
      if (hash) markNegativeCooldown(hash);
      logger.warn("Sources", "Isolated source enrichment failure", {
        sourceModule: mod.id,
        ...describeError(error),
      });
      // Never compound a primary source timeout/budget exhaustion with a second timeout in genericSource.
      if (mod.id === "generic" || mod.id === "youtube" || isTimeoutLike) return [item];
      const fallback = await tryGenericFallback(
        item,
        url,
        budget,
        options?.timeoutMs ?? DEFAULT_HTTP_ITEM_TIMEOUT_MS,
        options?.signal
      );
      return fallback ?? [item];
    }
  } finally {
    youtubeSemaphore?.release();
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
  budget?: HttpRequestBudget,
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
      const slotRows = activeSlots.map((slot) => ({
        slot,
        slotUrl: item[slot],
        slotCached: storedByHash.get(urlIdentityHash(item[slot])),
      }));
      if (slotRows.some((entry) => entry.slotCached?.status === "unavailable")) {
        output.set(item, []);
        continue;
      }
      if (slotRows.every((entry) => entry.slotCached?.status === "ok")) {
        output.set(
          item,
          slotRows.map(({ slot, slotUrl, slotCached }) =>
            applyStoredFacts(
              { ...item, url_video_hd: "", url_video: "", url_video_low: "", [slot]: slotUrl },
              slotCached!,
              slotUrl
            )
          )
        );
        continue;
      }
    } else {
      const cached = hash ? storedByHash.get(hash) : undefined;
      if (cached?.status === "unavailable") {
        output.set(item, []);
        continue;
      }
      if (cached?.status === "ok") {
        const hydrated = applyStoredFacts(item, cached, url);
        if (mod.id !== "youtube" || isVerifiedYoutubeHydration(hydrated)) {
          output.set(item, [hydrated]);
          continue;
        }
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
  budget: HttpRequestBudget,
  policy: LanguagePolicy,
  _quality?: QualityPreference,
  _hlsEnabled?: boolean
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
  budget: HttpRequestBudget,
  policy: LanguagePolicy,
  quality: QualityPreference,
  hlsEnabled: boolean,
  _foreground = true
): Promise<MatchedEpisodeInfo[]> {
  const enrichedMap = await enrichSourceAudio([...new Set(matches.map((m) => m.item))], budget);
  return matches.flatMap((match) =>
    selectLanguageVariants(enrichedMap.get(match.item) ?? [match.item], policy)
      .filter((candidate) => selectRenditions(candidate, quality, hlsEnabled).length > 0)
      .map((item) => ({ ...match, item }))
  );
}
