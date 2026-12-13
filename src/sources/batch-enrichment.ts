import { HttpRequestBudget } from "@/lib/fetch-retry";
import { describeError, logger } from "@/lib/logger";
import type { LanguagePolicy } from "@/lib/language-policy";
import { selectLanguageVariants } from "@/lib/language-editions";
import { selectRenditions, type QualityPreference } from "@/lib/rendition-quality";
import type { ApiResultItem, MatchedEpisodeInfo } from "@/types";
import { sourceModules } from "./modules";
import { genericSource } from "./generic";
import { applyLiveFacts, applyStoredFacts } from "./facts-hydration";
import {
  getStoredEnrichments,
  isInNegativeCooldown,
  markNegativeCooldown,
  saveStoredEnrichment,
  urlIdentityHash,
} from "./enrichment-store";
import type { SourceEnrichmentContext, SourceModule } from "./types";

const DEFAULT_BATCH_CONCURRENCY = 5;
const DEFAULT_ITEM_TIMEOUT_MS = 4_000;

function primaryItemUrl(item: ApiResultItem): string {
  return item.url_video_hd || item.url_video || item.url_video_low || item.url_website || "";
}

class EnrichmentTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Source enrichment timeout after ${timeoutMs}ms`);
    this.name = "EnrichmentTimeoutError";
  }
}

/**
 * Derive an isolated per-item HttpRequestBudget bounded by the parent operation's deadline.
 * Prevents concurrent workers from exhausting a shared caller attempt counter while never
 * extending past the parent request deadline.
 */
function createIsolatedItemBudget(
  parentBudget: HttpRequestBudget | undefined,
  attempts: number,
  timeoutMs: number
): { budget: HttpRequestBudget; timeoutMs: number } | null {
  const remainingParentMs = parentBudget
    ? parentBudget.deadlineAt - Date.now()
    : Math.min(timeoutMs, 15_000);
  if (remainingParentMs <= 0) return null;
  const effectiveTimeoutMs = Math.max(
    1,
    Math.min(Math.trunc(timeoutMs), Math.trunc(remainingParentMs), 15_000)
  );
  return {
    budget: new HttpRequestBudget(attempts, effectiveTimeoutMs),
    timeoutMs: effectiveTimeoutMs,
  };
}

async function withFirewallTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal
): Promise<T> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  parentSignal?.addEventListener("abort", onAbort, { once: true });
  if (parentSignal?.aborted) controller.abort();

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new EnrichmentTimeoutError(timeoutMs));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Error-firewalled parallel batch enrichment backed by persistent SourceEnrichment.
 * - Reads warm DB rows first (survives restarts with 0 external calls)
 * - Runs at bounded concurrency (default 5) with per-item timeout (default 4s)
 * - Isolates every failing/slow item: logs redacted error, sets short negative cooldown,
 *   and leaves the item neutral without ever breaking other items or throwing HTTP 503.
 */
export async function enrichSourceAudio(
  items: ApiResultItem[],
  budget?: HttpRequestBudget,
  options?: {
    concurrency?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    modules?: readonly SourceModule[];
  }
): Promise<Map<ApiResultItem, ApiResultItem[]>> {
  const output = new Map<ApiResultItem, ApiResultItem[]>();
  if (items.length === 0) return output;

  const activeModules = options?.modules ?? sourceModules;
  const concurrency = Math.max(1, Math.min(8, options?.concurrency ?? DEFAULT_BATCH_CONCURRENCY));
  const timeoutMs = options?.timeoutMs ?? DEFAULT_ITEM_TIMEOUT_MS;

  const renditionSlots = ["url_video_hd", "url_video", "url_video_low"] as const;
  const primaryUrls = items.map(primaryItemUrl);
  const allLookupUrls = items.flatMap((item, idx) => {
    const slots = renditionSlots.map((slot) => item[slot]).filter(Boolean);
    return slots.length > 0 ? slots : primaryUrls[idx] ? [primaryUrls[idx]] : [];
  });
  const storedByHash = await getStoredEnrichments(allLookupUrls);

  const queue: Array<{ item: ApiResultItem; url: string; hash: string }> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const url = primaryUrls[i];
    const hash = url ? urlIdentityHash(url) : "";
    const mod = activeModules.find((candidate) => candidate.matches(item)) ?? genericSource;
    const activeSlots = renditionSlots.filter((slot) => Boolean(item[slot]));
    const distinctSlotUrls = new Set(activeSlots.map((slot) => item[slot]));

    // Multi-rendition items (e.g. ARTE/ARD rows carrying separate DE and FR slots) must preserve
    // per-slot separation on warm DB cache hits so non-German slots are never relabelled German.
    if (mod.enrichRenditions && distinctSlotUrls.size > 1) {
      const slotRows = activeSlots.map((slot) => {
        const slotUrl = item[slot];
        const slotCached = storedByHash.get(urlIdentityHash(slotUrl));
        return { slot, slotUrl, slotCached };
      });
      if (slotRows.some((entry) => entry.slotCached?.status === "unavailable")) {
        output.set(item, []);
        continue;
      }
      if (slotRows.every((entry) => entry.slotCached?.status === "ok")) {
        output.set(
          item,
          slotRows.map(({ slot, slotUrl, slotCached }) =>
            applyStoredFacts(
              {
                ...item,
                url_video_hd: slot === "url_video_hd" ? slotUrl : "",
                url_video: slot === "url_video" ? slotUrl : "",
                url_video_low: slot === "url_video_low" ? slotUrl : "",
              },
              slotCached!,
              slotUrl
            )
          )
        );
        continue;
      }
      if (!url || (hash && isInNegativeCooldown(hash))) {
        output.set(item, [item]);
        continue;
      }
      queue.push({ item, url, hash });
      continue;
    }

    const cached = hash ? storedByHash.get(hash) : undefined;
    if (cached && cached.status === "unavailable") {
      output.set(item, []);
      continue;
    }
    if (cached && cached.status === "ok") {
      output.set(item, [applyStoredFacts(item, cached, url)]);
      continue;
    }
    if (!url || (hash && isInNegativeCooldown(hash))) {
      output.set(item, [item]);
      continue;
    }
    queue.push({ item, url, hash });
  }

  let cursor = 0;
  async function worker() {
    while (cursor < queue.length) {
      const idx = cursor++;
      const entry = queue[idx];
      if (!entry) break;
      const { item, url, hash } = entry;
      const mod = activeModules.find((candidate) => candidate.matches(item)) ?? genericSource;
      if (options?.signal?.aborted) {
        output.set(item, [item]);
        continue;
      }
      const scoped = createIsolatedItemBudget(budget, 12, timeoutMs);
      if (!scoped) {
        output.set(item, [item]);
        continue;
      }
      try {
        const enriched = await withFirewallTimeout(
          async (signal) => {
            const ctx: SourceEnrichmentContext = {
              budget: scoped.budget,
              signal,
              timeoutMs: scoped.timeoutMs,
            };
            if (mod.enrichRenditions) {
              const expanded = await mod.enrichRenditions(item, ctx);
              if (expanded !== null) {
                if (expanded.length === 0) {
                  await saveStoredEnrichment(
                    url,
                    {
                      sourceModule: mod.id,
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
                  const rowUrl = primaryItemUrl(row);
                  const dim = row.sourceVideoDimensions?.[0];
                  const availEndsAt =
                    row.sourceAvailability?.state === "declared_rights" &&
                    row.sourceAvailability.endsAt !== null
                      ? new Date(row.sourceAvailability.endsAt * 1000)
                      : null;
                  const rowExtra: Record<string, unknown> = {};
                  if (typeof row.bandwidthBps === "number" && row.bandwidthBps > 0) {
                    rowExtra.bandwidthBps = row.bandwidthBps;
                  }
                  if (row.sourceSubtitleTracks?.length) {
                    rowExtra.subtitleTracks = row.sourceSubtitleTracks;
                  }
                  if (row.sourceAudioTracks?.length) {
                    rowExtra.audioTracks = row.sourceAudioTracks;
                  }
                  await saveStoredEnrichment(rowUrl, {
                    sourceModule: mod.id,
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
                    availableUntil: availEndsAt,
                    ...(Object.keys(rowExtra).length > 0
                      ? { extraJson: JSON.stringify(rowExtra) }
                      : {}),
                    status: "ok",
                  });
                }
                return expanded;
              }
              if (mod.id !== "generic") {
                const fallbackFacts = await genericSource.enrich(item, ctx);
                if (fallbackFacts) {
                  await saveStoredEnrichment(url, fallbackFacts);
                  return [applyLiveFacts(item, fallbackFacts)];
                }
              }
              return [item];
            }
            const facts = await mod.enrich(item, ctx);
            if (!facts) {
              if (mod.id !== "generic" && mod.id !== "youtube") {
                const fallbackFacts = await genericSource.enrich(item, ctx);
                if (fallbackFacts) {
                  await saveStoredEnrichment(url, fallbackFacts);
                  return [applyLiveFacts(item, fallbackFacts)];
                }
              }
              return [item];
            }
            await saveStoredEnrichment(url, facts);
            if (facts.status === "unavailable") return [];
            return [applyLiveFacts(item, facts)];
          },
          scoped.timeoutMs,
          options?.signal
        );
        output.set(item, enriched);
      } catch (error) {
        if (hash) markNegativeCooldown(hash);
        logger.warn("Sources", "Isolated source enrichment failure", {
          sourceModule: mod.id,
          ...describeError(error),
        });
        // Never compound a primary source timeout with a second full timeout in genericSource.
        const timedOut = error instanceof EnrichmentTimeoutError;
        if (mod.id !== "generic" && !timedOut && !options?.signal?.aborted) {
          const fallbackScoped = createIsolatedItemBudget(budget, 4, timeoutMs);
          if (fallbackScoped) {
            try {
              const fallbackFacts = await withFirewallTimeout(
                (signal) =>
                  genericSource.enrich(item, {
                    budget: fallbackScoped.budget,
                    signal,
                    timeoutMs: fallbackScoped.timeoutMs,
                  }),
                fallbackScoped.timeoutMs,
                options?.signal
              );
              if (fallbackFacts) {
                await saveStoredEnrichment(url, fallbackFacts);
                output.set(item, [applyLiveFacts(item, fallbackFacts)]);
                continue;
              }
            } catch {
              /* Generic fallback failure stays isolated and leaves item neutral. */
            }
          }
        }
        output.set(item, [item]);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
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
  const enrichedMap = await enrichSourceAudio(items, budget);
  const expanded = items.flatMap((item) => enrichedMap.get(item) ?? [item]);
  return selectLanguageVariants(expanded, policy);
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
  const uniqueItems = [...new Set(matches.map((match) => match.item))];
  const enrichedMap = await enrichSourceAudio(uniqueItems, budget);
  const result: MatchedEpisodeInfo[] = [];
  for (const match of matches) {
    const candidates = selectLanguageVariants(enrichedMap.get(match.item) ?? [match.item], policy);
    for (const candidate of candidates) {
      const renditions = selectRenditions(candidate, quality, hlsEnabled);
      if (!renditions.length) continue;
      result.push({ ...match, item: candidate });
    }
  }
  return result;
}
