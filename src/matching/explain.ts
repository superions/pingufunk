import { prisma } from "@/lib/db";
import { getMinDurationSeconds, getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { getConfiguredLanguagePolicy } from "@/orchestration/content-search";
import { getCatalogueStore } from "@/catalogue/store";
import { catalogueEntryToApiItem, type CatalogueStore } from "@/catalogue/types";
import { getStoredEnrichments, urlIdentityHash } from "@/sources/enrichment-store";
import { classifyLanguageEdition, isLanguageEditionVisible } from "@/lib/language-editions";
import { isRenditionAllowed } from "@/lib/stream-url";
import {
  buildExplainCandidate,
  explainLanguageRejection,
  missingExplainResult,
  parseJsonStringArray,
  previewReleaseTitle,
  primaryUrl,
  summarizeEnrichment,
  type MatchExplainCandidate,
  type MatchExplainRequest,
  type MatchExplainResult,
  type StoredEnrichmentLike,
} from "./explain-common";
import { explainMovie } from "./explain-movie";
import { matchSonarrEpisodes } from "./series";
import type { ApiResultItem, TmdbMovieData, TvdbData } from "@/types";

export type { MatchExplainCandidate, MatchExplainRequest, MatchExplainResult };
export { explainMovie };

function hydrateWithEnrichment(
  item: ApiResultItem,
  enrichment: StoredEnrichmentLike | undefined
): ApiResultItem {
  if (!enrichment) return item;
  const firstSubtitleLanguage = parseJsonStringArray(enrichment.subtitleLanguagesJson)[0];
  return {
    ...item,
    ...(enrichment.audioLanguage ? { audioLanguage: enrichment.audioLanguage } : {}),
    ...(enrichment.audioDescription ? { audioDescription: true } : {}),
    ...(enrichment.signLanguage ? { signLanguage: true } : {}),
    ...(enrichment.originalVersion ? { originalVersion: true } : {}),
    ...(enrichment.clearSpeech ? { clearSpeech: true } : {}),
    ...(firstSubtitleLanguage ? { subtitleLanguage: firstSubtitleLanguage } : {}),
    ...(enrichment.availableUntil
      ? { availableUntil: enrichment.availableUntil.toISOString() }
      : {}),
  };
}

async function fetchHydratedCatalogueCandidates(
  store: CatalogueStore,
  searchTerms: readonly string[]
): Promise<{
  items: ApiResultItem[];
  enrichmentByItem: Map<ApiResultItem, StoredEnrichmentLike>;
}> {
  const rawItems: ApiResultItem[] = [];
  for (const term of searchTerms.slice(0, 3)) {
    const entries = await store.search({
      queries: [{ fields: ["topic", "title"], query: term }],
      limit: 50,
      sortBy: "broadcastAt",
      sortOrder: "desc",
    });
    for (const entry of entries) rawItems.push(catalogueEntryToApiItem(entry));
  }
  const deduped = [...new Map(rawItems.map((item) => [primaryUrl(item), item])).values()];
  const enrichmentMap = await getStoredEnrichments(deduped.map(primaryUrl).filter(Boolean));
  const enrichmentByItem = new Map<ApiResultItem, StoredEnrichmentLike>();
  const items = deduped.map((raw) => {
    const url = primaryUrl(raw);
    const enriched = url ? enrichmentMap.get(urlIdentityHash(url)) : undefined;
    const hydrated = hydrateWithEnrichment(raw, enriched);
    if (enriched) enrichmentByItem.set(hydrated, enriched);
    return hydrated;
  });
  return { items, enrichmentByItem };
}

async function loadReadOnlySeries(tvdbId: number): Promise<{
  source: "arr_inventory" | "metadata_cache" | "missing";
  show: TvdbData | null;
  aliases: string[];
  averageRuntimeMinutes: number | null;
}> {
  const [arrSeries, tvdbSeries] = await Promise.all([
    prisma.arrSeries.findUnique({
      where: { tvdbId },
      include: { episodes: true },
    }),
    prisma.tvdbSeries.findUnique({
      where: { id: tvdbId },
      include: { episodes: true },
    }),
  ]);

  if (arrSeries) {
    const aliases = parseJsonStringArray(arrSeries.aliasesJson);
    const episodes = arrSeries.episodes.map((ep) => ({
      id: ep.sonarrEpisodeId,
      seasonNumber: ep.seasonNumber,
      episodeNumber: ep.episodeNumber,
      name: ep.title,
      aired: ep.airDateUtc ?? (ep.airDate ? new Date(`${ep.airDate}T00:00:00Z`) : null),
      runtime: ep.runtimeMinutes ?? null,
      metadataSource: "sonarr" as const,
    }));
    const runtimes = episodes
      .map((ep) => ep.runtime)
      .filter((r): r is number => typeof r === "number" && r > 0);
    const avgRuntime =
      runtimes.length > 0
        ? Math.round(runtimes.reduce((a, b) => a + b, 0) / runtimes.length)
        : null;
    return {
      source: "arr_inventory",
      aliases,
      averageRuntimeMinutes: avgRuntime,
      show: {
        id: tvdbId,
        name: arrSeries.title,
        germanName: arrSeries.title,
        aliases: aliases.map((name) => ({ name, language: "deu" })),
        episodes,
        sonarrVerifiedCoordinates: episodes.map((ep) => `${ep.seasonNumber}:${ep.episodeNumber}`),
      },
    };
  }

  if (tvdbSeries) {
    const episodes = tvdbSeries.episodes.map((ep) => ({
      id: ep.id,
      seasonNumber: ep.seasonNumber,
      episodeNumber: ep.episodeNumber,
      name: ep.name ?? "",
      aired: ep.aired ?? null,
      runtime: ep.runtime ?? null,
      metadataSource: "sonarr" as const,
    }));
    return {
      source: "metadata_cache",
      aliases: tvdbSeries.germanName ? [tvdbSeries.germanName] : [],
      averageRuntimeMinutes: null,
      show: {
        id: tvdbId,
        name: tvdbSeries.name,
        germanName: tvdbSeries.germanName ?? tvdbSeries.name,
        aliases: tvdbSeries.germanName ? [{ name: tvdbSeries.germanName, language: "deu" }] : [],
        episodes,
        sonarrVerifiedCoordinates: episodes.map((ep) => `${ep.seasonNumber}:${ep.episodeNumber}`),
      },
    };
  }

  return { source: "missing", show: null, aliases: [], averageRuntimeMinutes: null };
}

async function loadReadOnlyMovie(tmdbId: number): Promise<{
  source: "arr_inventory" | "metadata_cache" | "missing";
  movie: TmdbMovieData | null;
  aliases: string[];
}> {
  const [arrMovie, tmdbMovie] = await Promise.all([
    prisma.arrMovie.findUnique({ where: { tmdbId } }),
    prisma.tmdbMovie.findUnique({ where: { tmdbId } }),
  ]);

  if (arrMovie) {
    const aliases = parseJsonStringArray(arrMovie.aliasesJson);
    return {
      source: "arr_inventory",
      aliases,
      movie: {
        tmdbId,
        imdbId: arrMovie.imdbId ?? null,
        title: arrMovie.originalTitle || arrMovie.title,
        germanTitle: arrMovie.title,
        releaseDate: arrMovie.year ? `${arrMovie.year}-01-01` : null,
        productionYear: arrMovie.year ?? null,
        runtime: arrMovie.runtimeMinutes ?? null,
        aliases,
      },
    };
  }

  if (tmdbMovie) {
    const aliases = parseJsonStringArray(tmdbMovie.aliasesJson);
    return {
      source: "metadata_cache",
      aliases,
      movie: {
        tmdbId,
        imdbId: tmdbMovie.imdbId ?? null,
        title: tmdbMovie.title,
        germanTitle: tmdbMovie.germanTitle || tmdbMovie.title,
        releaseDate: tmdbMovie.productionYear ? `${tmdbMovie.productionYear}-01-01` : null,
        productionYear: tmdbMovie.productionYear ?? null,
        runtime: tmdbMovie.runtimeMinutes ?? null,
        aliases,
      },
    };
  }

  return { source: "missing", movie: null, aliases: [] };
}

/**
 * Strictly zero-write, zero-grab dry-run diagnostic explaining every stage of
 * Pingufunk's linear matching pipeline for a TVDB series or TMDB movie.
 * Safe to invoke even under `PINGUFUNK_WRITES_ENABLED=0`.
 */
export async function explainMatch(
  query: MatchExplainRequest,
  options?: { store?: CatalogueStore }
): Promise<MatchExplainResult> {
  const store = options?.store ?? getCatalogueStore();
  const [languagePolicy, minDurationSeconds, movieToleranceRaw, movieYearTolRaw, sonarrTolRaw] =
    await Promise.all([
      getConfiguredLanguagePolicy(),
      getMinDurationSeconds(),
      getSetting("matching.movie.tolerancePercent"),
      getSetting("matching.movie.yearTolerance"),
      getSetting("matching.sonarr.tolerancePercent"),
    ]);

  const movieTolerance = Number(
    configuredSetting("matching.movie.tolerancePercent", movieToleranceRaw)
  );
  const movieYearTolerance = Number(
    configuredSetting("matching.movie.yearTolerance", movieYearTolRaw)
  );
  const sonarrTolerance = Number(
    configuredSetting("matching.sonarr.tolerancePercent", sonarrTolRaw)
  );

  if (query.kind === "series") {
    const loaded = await loadReadOnlySeries(query.tvdbId);
    if (!loaded.show) return missingExplainResult(query);

    const searchTerms = [
      ...new Set([loaded.show.name, loaded.show.germanName, ...loaded.aliases].filter(Boolean)),
    ] as string[];
    const { items, enrichmentByItem } = await fetchHydratedCatalogueCandidates(store, searchTerms);

    const candidates: MatchExplainCandidate[] = items.map((item) => {
      const edition = classifyLanguageEdition(item);
      const policyAllowed = isLanguageEditionVisible(edition, languagePolicy);
      const policyReason = explainLanguageRejection(edition, policyAllowed);
      const enrichmentSummary = summarizeEnrichment(item, edition, enrichmentByItem.get(item));
      const hasStream = [item.url_video, item.url_video_low, item.url_video_hd].some((u) =>
        isRenditionAllowed(u, true)
      );

      if (!hasStream) {
        const reason = "Kein zulässiger MP4-/HLS-Stream vorhanden";
        return buildExplainCandidate(
          item,
          enrichmentSummary,
          edition,
          policyAllowed,
          policyReason,
          {
            matching: { matched: false, detail: reason },
            verdict: "rejected",
            releaseTitle: null,
            rejectionStage: "stream",
            rejectionReason: reason,
          }
        );
      }

      const matches = matchSonarrEpisodes(
        loaded.show!,
        [item],
        0,
        sonarrTolerance,
        languagePolicy,
        true,
        true
      );
      const filteredMatches =
        query.season !== undefined || query.episode !== undefined
          ? matches.filter(
              (m) =>
                (query.season === undefined || m.episode.seasonNumber === query.season) &&
                (query.episode === undefined || m.episode.episodeNumber === query.episode)
            )
          : matches;

      const best = filteredMatches[0];
      if (!best) {
        const reason =
          matches.length > 0
            ? `Passt zu S${String(matches[0].episode.seasonNumber).padStart(2, "0")}E${String(matches[0].episode.episodeNumber).padStart(2, "0")}, nicht zur abgefragten Episode`
            : "Keine eindeutige Episoden- oder Laufzeit-Übereinstimmung gegen den Serienbestand";
        return buildExplainCandidate(
          item,
          enrichmentSummary,
          edition,
          policyAllowed,
          policyReason,
          {
            matching: { matched: false, detail: reason },
            verdict: "rejected",
            releaseTitle: null,
            rejectionStage: "matching",
            rejectionReason: reason,
          }
        );
      }

      const epCode = `S${String(best.episode.seasonNumber).padStart(2, "0")}E${String(best.episode.episodeNumber).padStart(2, "0")}`;
      if (!policyAllowed) {
        return buildExplainCandidate(item, enrichmentSummary, edition, false, policyReason, {
          matching: { matched: true, detail: `Zugeordnet zu ${epCode}`, matchedEpisode: epCode },
          verdict: "rejected",
          releaseTitle: null,
          rejectionStage: "language_policy",
          rejectionReason: policyReason,
        });
      }

      return buildExplainCandidate(item, enrichmentSummary, edition, true, policyReason, {
        matching: { matched: true, detail: `Zugeordnet zu ${epCode}`, matchedEpisode: epCode },
        verdict: "matched",
        releaseTitle: previewReleaseTitle(
          loaded.show!.germanName ?? loaded.show!.name,
          epCode,
          item,
          edition
        ),
        rejectionStage: null,
        rejectionReason: null,
      });
    });

    return {
      query,
      target: {
        found: true,
        source: loaded.source,
        title: loaded.show.germanName ?? loaded.show.name,
        year: null,
        runtimeMinutes: loaded.averageRuntimeMinutes,
        aliases: loaded.aliases,
      },
      catalogueCount: items.length,
      matchedCount: candidates.filter((c) => c.verdict === "matched").length,
      rejectedCount: candidates.filter((c) => c.verdict === "rejected").length,
      candidates,
    };
  }

  // Movie path — delegates evaluation to pure `explainMovie` so live search and debugger share one owner.
  const loaded = await loadReadOnlyMovie(query.tmdbId);
  if (!loaded.movie) return missingExplainResult(query);

  const searchTerms = [
    ...new Set(
      [loaded.movie.germanTitle, loaded.movie.title, ...loaded.aliases].filter((t): t is string =>
        Boolean(t && t.trim())
      )
    ),
  ];
  const { items, enrichmentByItem } = await fetchHydratedCatalogueCandidates(store, searchTerms);
  const candidates = await explainMovie(items, loaded.movie, {
    minDurationSeconds,
    movieTolerance,
    movieYearTolerance,
    languagePolicy,
    enrichmentByItem,
  });

  return {
    query,
    target: {
      found: true,
      source: loaded.source,
      title: loaded.movie.germanTitle || loaded.movie.title,
      year: loaded.movie.productionYear ?? null,
      runtimeMinutes: loaded.movie.runtime,
      aliases: loaded.aliases,
    },
    catalogueCount: items.length,
    matchedCount: candidates.filter((c) => c.verdict === "matched").length,
    rejectedCount: candidates.filter((c) => c.verdict === "rejected").length,
    candidates,
  };
}
