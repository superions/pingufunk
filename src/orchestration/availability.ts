import { resolutionBucket } from "@/lib/rendition-quality";
import { getCatalogueStore } from "@/catalogue/store";
import {
  catalogueEntryToApiItem,
  normalizeCatalogueText,
  type CatalogueStore,
} from "@/catalogue/types";
import { getStoredEnrichments, urlIdentityHash } from "@/sources/enrichment-store";
import { youtubeSearchAdapter } from "@/orchestration/youtube/search";
import { listArrMovieSnapshots, listWantedArrEpisodes } from "@/inventory/store";
import type { ApiResultItem } from "@/types";
import {
  buildMatchExplainHref,
  computeSeriesEpisodeAvailability,
  type WantedEpisodeAvailability,
} from "./episode-availability";

export type { WantedEpisodeAvailability };

export interface SourceAvailabilityBadge {
  source: string;
  sourceModule: string;
  resolution: string | null;
  audioLanguage: string | null;
  adOrOvOnly: boolean;
  availableUntil: string | null;
  label: string;
  url: string;
}

export interface WantedSeriesAvailability {
  kind: "series";
  tvdbId: number;
  title: string;
  missingEpisodeCount: number;
  sampleEpisodes: Array<{
    seasonNumber: number;
    episodeNumber: number;
    title: string;
    airDate: string | null;
  }>;
  episodes: WantedEpisodeAvailability[];
  status: "available" | "ad_or_ov_only" | "not_found";
  earliestAvailableUntil: string | null;
  sources: SourceAvailabilityBadge[];
  searchHref: string;
  matchExplainHref: string;
  syncedAt: string;
}

export interface WantedMovieAvailability {
  kind: "movie";
  tmdbId: number;
  imdbId: string | null;
  title: string;
  year: number | null;
  status: "available" | "ad_or_ov_only" | "not_found";
  earliestAvailableUntil: string | null;
  sources: SourceAvailabilityBadge[];
  searchHref: string;
  matchExplainHref: string;
  syncedAt: string;
}

export interface InventoryAvailabilityResponse {
  series: WantedSeriesAvailability[];
  movies: WantedMovieAvailability[];
  summary: {
    wantedSeriesCount: number;
    wantedEpisodeCount: number;
    wantedMovieCount: number;
    availableSeriesCount: number;
    availableMovieCount: number;
    expiringSoonCount: number;
    catalogueItemCount: number;
  };
}

function primaryUrl(item: ApiResultItem): string {
  return item.url_video_hd || item.url_video || item.url_video_low || item.url_website || "";
}

function sourceDisplayName(channel: string, sourceModule?: string): string {
  if (sourceModule === "youtube") return "YouTube";
  if (sourceModule === "arte" || /^arte/i.test(channel)) return "ARTE";
  if (sourceModule === "srf" || /^srf/i.test(channel)) return "SRF";
  if (sourceModule === "orf" || /^orf/i.test(channel)) return channel || "ORF";
  if (sourceModule === "zdf") return channel || "ZDF";
  if (sourceModule === "ard") return channel || "ARD";
  return channel || "Mediathek";
}

const EXPIRING_SOON_DAYS = 7;
const MS_PER_DAY = 86_400_000;

function futureIsoOrNull(date: Date | null | undefined, nowMs: number): string | null {
  if (!date) return null;
  const time = date.getTime();
  if (!Number.isFinite(time) || time <= nowMs) return null;
  return date.toISOString();
}

function earliestIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) <= Date.parse(b) ? a : b;
}

function isWithinDays(iso: string | null, nowMs: number, days: number): boolean {
  if (!iso) return false;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) && ts > nowMs && ts <= nowMs + days * MS_PER_DAY;
}

function buildSourceBadges(
  items: ApiResultItem[],
  enrichmentMap: Awaited<ReturnType<typeof getStoredEnrichments>>,
  nowMs: number
): {
  status: "available" | "ad_or_ov_only" | "not_found";
  badges: SourceAvailabilityBadge[];
  earliestAvailableUntil: string | null;
} {
  if (items.length === 0) {
    return { status: "not_found", badges: [], earliestAvailableUntil: null };
  }
  const bySource = new Map<string, SourceAvailabilityBadge>();
  let hasStandardAvailable = false;
  let earliestAvailableUntil: string | null = null;

  for (const item of items) {
    const url = primaryUrl(item);
    const hash = url ? urlIdentityHash(url) : "";
    const enriched = hash ? enrichmentMap.get(hash) : undefined;
    const isYoutube = item.sourceProviderId === "youtube";
    const sourceModule = isYoutube ? "youtube" : (enriched?.sourceModule ?? "generic");
    const source = sourceDisplayName(item.channel, sourceModule);
    const resolution =
      enriched?.width && enriched?.height
        ? resolutionBucket(enriched.width, enriched.height)
        : null;
    const resLabel = resolution && resolution !== "UNKNOWN" ? resolution : null;
    const audioLanguage = enriched?.audioLanguage ?? item.audioLanguage ?? null;
    const isAdOrOvOnly = Boolean(
      enriched &&
      (enriched.audioDescription ||
        enriched.signLanguage ||
        (enriched.originalVersion && audioLanguage !== "de"))
    );
    const availableUntil = futureIsoOrNull(enriched?.availableUntil, nowMs);
    earliestAvailableUntil = earliestIso(earliestAvailableUntil, availableUntil);
    if (!isAdOrOvOnly) hasStandardAvailable = true;

    const parts = [source];
    if (resLabel) parts.push(resLabel);
    if (isAdOrOvOnly) {
      parts.push(
        enriched?.audioDescription ? "nur AD" : enriched?.signLanguage ? "nur DGS" : "nur OV"
      );
    } else if (audioLanguage) {
      parts.push(audioLanguage.toUpperCase());
    }
    const label = parts.join(" ");
    const key = `${source}:${isAdOrOvOnly ? "alt" : "std"}`;
    const existing = bySource.get(key);
    // Prefer higher resolution or enriched entries for the same broadcaster, retaining earliest expiry.
    if (!existing || (!existing.resolution && resLabel)) {
      bySource.set(key, {
        source,
        sourceModule,
        resolution: resLabel,
        audioLanguage,
        adOrOvOnly: isAdOrOvOnly,
        availableUntil: earliestIso(existing?.availableUntil ?? null, availableUntil),
        label,
        url,
      });
    } else if (availableUntil) {
      existing.availableUntil = earliestIso(existing.availableUntil, availableUntil);
    }
  }

  const badges = [...bySource.values()];
  return {
    status: hasStandardAvailable ? "available" : "ad_or_ov_only",
    badges,
    earliestAvailableUntil,
  };
}

/**
 * Derive per-source availability purely from ArrInventory (Säule 2) × CatalogueStore + YouTube (Säule 3b)
 * × SourceEnrichment (Säule 3a). Never stores or mutates an independent ownership state.
 */
export async function computeInventoryAvailability(options?: {
  store?: CatalogueStore;
  type?: "all" | "series" | "movies";
  availability?: "all" | "available" | "not_found";
  expiringWithinDays?: number;
  now?: Date;
}): Promise<InventoryAvailabilityResponse> {
  const store = options?.store ?? getCatalogueStore();
  const typeFilter = options?.type ?? "all";
  const availFilter = options?.availability ?? "all";
  const expiringWithinDays =
    typeof options?.expiringWithinDays === "number" &&
    Number.isInteger(options.expiringWithinDays) &&
    options.expiringWithinDays >= 1 &&
    options.expiringWithinDays <= 90
      ? options.expiringWithinDays
      : undefined;
  const nowMs = (options?.now ?? new Date()).getTime();

  const [catalogueStatus, wantedEpisodes, wantedMovies, youtubeItems] = await Promise.all([
    store.status().catch(() => ({ itemCount: 0 })),
    typeFilter === "movies" ? Promise.resolve([]) : listWantedArrEpisodes(),
    typeFilter === "series"
      ? Promise.resolve([])
      : listArrMovieSnapshots({ monitoredOnly: true, missingOnly: true }),
    youtubeSearchAdapter
      .searchWindow([], 500, { deferLanguageSelection: true }, true)
      .then((res) => res.items)
      .catch(() => [] as ApiResultItem[]),
  ]);

  // Group wanted episodes by series tvdbId.
  const seriesGroups = new Map<
    number,
    {
      title: string;
      aliases: string[];
      syncedAt: Date;
      episodes: Array<{
        seasonNumber: number;
        episodeNumber: number;
        title: string;
        airDate: string | null;
      }>;
    }
  >();
  for (const { series, episode } of wantedEpisodes) {
    let group = seriesGroups.get(series.tvdbId);
    if (!group) {
      group = {
        title: series.title,
        aliases: series.aliases,
        syncedAt: series.syncedAt,
        episodes: [],
      };
      seriesGroups.set(series.tvdbId, group);
    }
    group.episodes.push({
      seasonNumber: episode.seasonNumber,
      episodeNumber: episode.episodeNumber,
      title: episode.title,
      airDate: episode.airDate,
    });
  }

  // Gather candidate items from local CatalogueStore + YouTube catalogue.
  const seriesCandidates = new Map<number, ApiResultItem[]>();
  const movieCandidates = new Map<number, ApiResultItem[]>();
  const allUrls: string[] = [];

  for (const [tvdbId, group] of seriesGroups) {
    const terms = [
      ...new Set([group.title, ...group.aliases].map((t) => t.trim()).filter(Boolean)),
    ];
    const items: ApiResultItem[] = [];
    if (catalogueStatus.itemCount > 0) {
      for (const term of terms.slice(0, 2)) {
        const entries = await store.search({
          queries: [{ fields: ["topic", "title"], query: term }],
          limit: 30,
          sortBy: "broadcastAt",
          sortOrder: "desc",
        });
        for (const entry of entries) items.push(catalogueEntryToApiItem(entry));
      }
    }
    const normTerms = terms.map(normalizeCatalogueText).filter(Boolean);
    for (const yt of youtubeItems) {
      const boundSeries =
        yt.sourceRef?.programme.kind === "series" && yt.sourceRef.programme.targetId === tvdbId;
      const ytText = normalizeCatalogueText(`${yt.topic} ${yt.title}`);
      if (boundSeries || normTerms.some((term) => term.length >= 3 && ytText.includes(term))) {
        items.push(yt);
      }
    }
    const deduped = [...new Map(items.map((item) => [primaryUrl(item), item])).values()];
    seriesCandidates.set(tvdbId, deduped);
    for (const item of deduped) {
      const url = primaryUrl(item);
      if (url) allUrls.push(url);
    }
  }

  for (const movie of wantedMovies) {
    const terms = [
      ...new Set(
        [movie.title, movie.originalTitle, ...movie.aliases].map((t) => t.trim()).filter(Boolean)
      ),
    ];
    const items: ApiResultItem[] = [];
    if (catalogueStatus.itemCount > 0) {
      for (const term of terms.slice(0, 2)) {
        const entries = await store.search({
          queries: [{ fields: ["topic", "title"], query: term }],
          limit: 20,
          sortBy: "broadcastAt",
          sortOrder: "desc",
        });
        for (const entry of entries) items.push(catalogueEntryToApiItem(entry));
      }
    }
    const normTerms = terms.map(normalizeCatalogueText).filter(Boolean);
    for (const yt of youtubeItems) {
      const boundMovie =
        yt.sourceRef?.programme.kind === "movie" &&
        yt.sourceRef.programme.targetId === movie.tmdbId;
      const ytText = normalizeCatalogueText(`${yt.topic} ${yt.title}`);
      if (boundMovie || normTerms.some((term) => term.length >= 3 && ytText.includes(term))) {
        items.push(yt);
      }
    }
    const deduped = [...new Map(items.map((item) => [primaryUrl(item), item])).values()];
    movieCandidates.set(movie.tmdbId, deduped);
    for (const item of deduped) {
      const url = primaryUrl(item);
      if (url) allUrls.push(url);
    }
  }

  const enrichmentMap = await getStoredEnrichments(allUrls);

  const allSeriesResults: WantedSeriesAvailability[] = [];
  for (const [tvdbId, group] of seriesGroups) {
    const candidates = seriesCandidates.get(tvdbId) ?? [];
    const { status, badges, earliestAvailableUntil } = buildSourceBadges(
      candidates,
      enrichmentMap,
      nowMs
    );
    const episodes = computeSeriesEpisodeAvailability(
      tvdbId,
      group.episodes,
      candidates,
      (matchedItems) => buildSourceBadges(matchedItems, enrichmentMap, nowMs)
    );
    allSeriesResults.push({
      kind: "series",
      tvdbId,
      title: group.title,
      missingEpisodeCount: group.episodes.length,
      sampleEpisodes: group.episodes.slice(0, 5),
      episodes,
      status,
      earliestAvailableUntil,
      sources: badges,
      searchHref: `/search?q=${encodeURIComponent(group.title)}`,
      matchExplainHref: buildMatchExplainHref({ kind: "series", tvdbId }),
      syncedAt: group.syncedAt.toISOString(),
    });
  }

  const allMovieResults: WantedMovieAvailability[] = [];
  for (const movie of wantedMovies) {
    const { status, badges, earliestAvailableUntil } = buildSourceBadges(
      movieCandidates.get(movie.tmdbId) ?? [],
      enrichmentMap,
      nowMs
    );
    allMovieResults.push({
      kind: "movie",
      tmdbId: movie.tmdbId,
      imdbId: movie.imdbId,
      title: movie.title,
      year: movie.year,
      status,
      earliestAvailableUntil,
      sources: badges,
      searchHref: `/search?type=movies&q=${encodeURIComponent(movie.title)}`,
      matchExplainHref: buildMatchExplainHref({ kind: "movie", tmdbId: movie.tmdbId }),
      syncedAt: movie.syncedAt.toISOString(),
    });
  }

  const matchesFilter = (
    status: "available" | "ad_or_ov_only" | "not_found",
    earliest: string | null
  ) => {
    if (expiringWithinDays !== undefined && !isWithinDays(earliest, nowMs, expiringWithinDays)) {
      return false;
    }
    if (availFilter === "all") return true;
    if (availFilter === "available") return status === "available" || status === "ad_or_ov_only";
    return status === "not_found";
  };

  const sortByExpiryAsc = <T extends { earliestAvailableUntil: string | null; title: string }>(
    list: T[]
  ): T[] => {
    if (expiringWithinDays === undefined) return list;
    return [...list].sort((a, b) => {
      const ta = a.earliestAvailableUntil
        ? Date.parse(a.earliestAvailableUntil)
        : Number.MAX_SAFE_INTEGER;
      const tb = b.earliestAvailableUntil
        ? Date.parse(b.earliestAvailableUntil)
        : Number.MAX_SAFE_INTEGER;
      return ta !== tb ? ta - tb : a.title.localeCompare(b.title, "de");
    });
  };

  const expiringSoonCount =
    allSeriesResults.filter((s) =>
      isWithinDays(s.earliestAvailableUntil, nowMs, EXPIRING_SOON_DAYS)
    ).length +
    allMovieResults.filter((m) => isWithinDays(m.earliestAvailableUntil, nowMs, EXPIRING_SOON_DAYS))
      .length;

  return {
    series: sortByExpiryAsc(
      allSeriesResults.filter((item) => matchesFilter(item.status, item.earliestAvailableUntil))
    ),
    movies: sortByExpiryAsc(
      allMovieResults.filter((item) => matchesFilter(item.status, item.earliestAvailableUntil))
    ),
    summary: {
      wantedSeriesCount: allSeriesResults.length,
      wantedEpisodeCount: wantedEpisodes.length,
      wantedMovieCount: allMovieResults.length,
      availableSeriesCount: allSeriesResults.filter((s) => s.status === "available").length,
      availableMovieCount: allMovieResults.filter((m) => m.status === "available").length,
      expiringSoonCount,
      catalogueItemCount: catalogueStatus.itemCount,
    },
  };
}
