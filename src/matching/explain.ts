import { prisma } from "@/lib/db";
import { getMinDurationSeconds, getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { getConfiguredLanguagePolicy } from "@/services/content-search";
import { getCatalogueStore } from "@/catalogue/store";
import { catalogueEntryToApiItem, type CatalogueStore } from "@/catalogue/types";
import { getStoredEnrichments, urlIdentityHash } from "@/sources/enrichment-store";
import { classifyLanguageEdition, isLanguageEditionVisible } from "@/services/language-editions";
import { verifiedDurationCheck } from "@/lib/verified-duration";
import { isRenditionAllowed } from "@/lib/stream-url";
import { matchMovieItems } from "./movies";
import { matchSonarrEpisodes } from "./series";
import { movieSourceTitle, normalizeMovieTitle } from "./title-normalize";
import type { ApiResultItem, TmdbMovieData, TvdbData } from "@/types";

export type MatchExplainRequest =
  | { kind: "series"; tvdbId: number; season?: number; episode?: number }
  | { kind: "movie"; tmdbId: number };

export interface MatchExplainCandidate {
  channel: string;
  topic: string;
  title: string;
  durationSeconds: number;
  broadcastAt: number;
  enrichment: {
    cached: boolean;
    sourceModule: string | null;
    audioLanguage: string | null;
    resolution: string | null;
    audioDescription: boolean;
    signLanguage: boolean;
    originalVersion: boolean;
    clearSpeech: boolean;
    availableUntil: string | null;
  };
  languagePolicy: {
    allowed: boolean;
    audioEvidence: "german" | "other" | "unknown";
    reason: string;
  };
  matching: {
    matched: boolean;
    detail: string;
    matchedEpisode?: string;
  };
  verdict: "matched" | "rejected";
  releaseTitle: string | null;
  rejectionStage: "stream" | "matching" | "language_policy" | null;
  rejectionReason: string | null;
}

export interface MatchExplainResult {
  query: MatchExplainRequest;
  target: {
    found: boolean;
    source: "arr_inventory" | "metadata_cache" | "missing";
    title: string | null;
    year: number | null;
    runtimeMinutes: number | null;
    aliases: string[];
  };
  catalogueCount: number;
  matchedCount: number;
  rejectedCount: number;
  candidates: MatchExplainCandidate[];
}

function primaryUrl(item: ApiResultItem): string {
  return item.url_video_hd || item.url_video || item.url_video_low || item.url_website || "";
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
      : [];
  } catch {
    return [];
  }
}

function hydrateWithEnrichment(
  item: ApiResultItem,
  enrichment: Awaited<ReturnType<typeof getStoredEnrichments>> extends Map<string, infer V>
    ? V | undefined
    : never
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

function explainLanguageRejection(
  edition: ReturnType<typeof classifyLanguageEdition>,
  allowed: boolean
): string {
  if (allowed) {
    if (edition.audioEvidence === "german") return "Deutsch nachgewiesen (zugelassen)";
    if (edition.audioEvidence === "unknown") return "Ungeprüfte Fassung (per Policy zugelassen)";
    return "Fremdsprache (per Policy zugelassen)";
  }
  if (edition.audioDescription) return "Ausgeschlossen durch LanguagePolicy: Audiodeskription (AD)";
  if (edition.signLanguage) return "Ausgeschlossen durch LanguagePolicy: Gebärdensprache (DGS)";
  if (edition.clearSpeech) return "Ausgeschlossen durch LanguagePolicy: Klare Sprache";
  if (edition.originalVersion || edition.audioEvidence === "other") {
    return edition.germanSubtitles
      ? "Ausgeschlossen durch LanguagePolicy: Originalton mit deutschen Untertiteln (OmU)"
      : "Ausgeschlossen durch LanguagePolicy: Originalton / Fremdsprache (OV)";
  }
  return "Ausgeschlossen durch LanguagePolicy: Ungeprüfte Fassung ohne Sprachnachweis";
}

function sanitizeReleaseSegment(text: string): string {
  return text
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/Ä/g, "Ae")
    .replace(/Ö/g, "Oe")
    .replace(/Ü/g, "Ue")
    .replace(/ß/g, "ss")
    .replace(/[^A-Za-z0-9]+/g, ".")
    .replace(/^\.+|\.+$/g, "");
}

function previewReleaseTitle(
  baseTitle: string,
  suffix: string,
  item: ApiResultItem,
  edition: ReturnType<typeof classifyLanguageEdition>
): string {
  const tokens = [sanitizeReleaseSegment(baseTitle), suffix];
  if (edition.audioEvidence === "german") tokens.push("GERMAN");
  if (edition.titleTokens.length > 0) tokens.push(...edition.titleTokens);
  tokens.push(item.url_video_hd ? "1080p" : "720p", "WEB", "H264-Pingufunk");
  return tokens.filter(Boolean).join(".");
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
    if (!loaded.show) {
      return {
        query,
        target: {
          found: false,
          source: "missing",
          title: null,
          year: null,
          runtimeMinutes: null,
          aliases: [],
        },
        catalogueCount: 0,
        matchedCount: 0,
        rejectedCount: 0,
        candidates: [],
      };
    }

    const searchTerms = [
      ...new Set([loaded.show.name, loaded.show.germanName, ...loaded.aliases].filter(Boolean)),
    ] as string[];
    const rawItems: ApiResultItem[] = [];
    for (const term of searchTerms.slice(0, 3)) {
      const entries = await store.search({
        queries: [{ fields: ["topic", "title"], query: term }],
        limit: 25,
        sortBy: "broadcastAt",
        sortOrder: "desc",
      });
      for (const entry of entries) rawItems.push(catalogueEntryToApiItem(entry));
    }
    const deduped = [...new Map(rawItems.map((item) => [primaryUrl(item), item])).values()];
    const enrichmentMap = await getStoredEnrichments(deduped.map(primaryUrl).filter(Boolean));

    const candidates: MatchExplainCandidate[] = deduped.map((raw) => {
      const url = primaryUrl(raw);
      const enriched = url ? enrichmentMap.get(urlIdentityHash(url)) : undefined;
      const item = hydrateWithEnrichment(raw, enriched);
      const edition = classifyLanguageEdition(item);
      const policyAllowed = isLanguageEditionVisible(edition, languagePolicy);
      const policyReason = explainLanguageRejection(edition, policyAllowed);
      const hasStream = [item.url_video, item.url_video_low, item.url_video_hd].some((u) =>
        isRenditionAllowed(u, true)
      );

      const enrichmentSummary = {
        cached: Boolean(enriched),
        sourceModule: enriched?.sourceModule ?? null,
        audioLanguage: enriched?.audioLanguage ?? item.audioLanguage ?? null,
        resolution:
          enriched?.width && enriched?.height ? `${enriched.width}x${enriched.height}` : null,
        audioDescription: Boolean(enriched?.audioDescription || edition.audioDescription),
        signLanguage: Boolean(enriched?.signLanguage || edition.signLanguage),
        originalVersion: Boolean(enriched?.originalVersion || edition.originalVersion),
        clearSpeech: Boolean(enriched?.clearSpeech || edition.clearSpeech),
        availableUntil: enriched?.availableUntil?.toISOString() ?? null,
      };

      if (!hasStream) {
        return {
          channel: item.channel,
          topic: item.topic,
          title: item.title,
          durationSeconds: item.duration,
          broadcastAt: item.filmlisteTimestamp,
          enrichment: enrichmentSummary,
          languagePolicy: {
            allowed: policyAllowed,
            audioEvidence: edition.audioEvidence,
            reason: policyReason,
          },
          matching: { matched: false, detail: "Kein zulässiger MP4-/HLS-Stream vorhanden" },
          verdict: "rejected",
          releaseTitle: null,
          rejectionStage: "stream",
          rejectionReason: "Kein zulässiger MP4-/HLS-Stream vorhanden",
        };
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
        return {
          channel: item.channel,
          topic: item.topic,
          title: item.title,
          durationSeconds: item.duration,
          broadcastAt: item.filmlisteTimestamp,
          enrichment: enrichmentSummary,
          languagePolicy: {
            allowed: policyAllowed,
            audioEvidence: edition.audioEvidence,
            reason: policyReason,
          },
          matching: { matched: false, detail: reason },
          verdict: "rejected",
          releaseTitle: null,
          rejectionStage: "matching",
          rejectionReason: reason,
        };
      }

      const epCode = `S${String(best.episode.seasonNumber).padStart(2, "0")}E${String(best.episode.episodeNumber).padStart(2, "0")}`;
      if (!policyAllowed) {
        return {
          channel: item.channel,
          topic: item.topic,
          title: item.title,
          durationSeconds: item.duration,
          broadcastAt: item.filmlisteTimestamp,
          enrichment: enrichmentSummary,
          languagePolicy: {
            allowed: false,
            audioEvidence: edition.audioEvidence,
            reason: policyReason,
          },
          matching: { matched: true, detail: `Zugeordnet zu ${epCode}`, matchedEpisode: epCode },
          verdict: "rejected",
          releaseTitle: null,
          rejectionStage: "language_policy",
          rejectionReason: policyReason,
        };
      }

      return {
        channel: item.channel,
        topic: item.topic,
        title: item.title,
        durationSeconds: item.duration,
        broadcastAt: item.filmlisteTimestamp,
        enrichment: enrichmentSummary,
        languagePolicy: {
          allowed: true,
          audioEvidence: edition.audioEvidence,
          reason: policyReason,
        },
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
      };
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
      catalogueCount: deduped.length,
      matchedCount: candidates.filter((c) => c.verdict === "matched").length,
      rejectedCount: candidates.filter((c) => c.verdict === "rejected").length,
      candidates,
    };
  }

  // Movie path
  const loaded = await loadReadOnlyMovie(query.tmdbId);
  if (!loaded.movie) {
    return {
      query,
      target: {
        found: false,
        source: "missing",
        title: null,
        year: null,
        runtimeMinutes: null,
        aliases: [],
      },
      catalogueCount: 0,
      matchedCount: 0,
      rejectedCount: 0,
      candidates: [],
    };
  }

  const searchTerms = [
    ...new Set(
      [loaded.movie.germanTitle, loaded.movie.title, ...loaded.aliases].filter((t): t is string =>
        Boolean(t && t.trim())
      )
    ),
  ];
  const rawItems: ApiResultItem[] = [];
  for (const term of searchTerms.slice(0, 3)) {
    const entries = await store.search({
      queries: [{ fields: ["topic", "title"], query: term }],
      limit: 25,
      sortBy: "broadcastAt",
      sortOrder: "desc",
    });
    for (const entry of entries) rawItems.push(catalogueEntryToApiItem(entry));
  }
  const deduped = [...new Map(rawItems.map((item) => [primaryUrl(item), item])).values()];
  const enrichmentMap = await getStoredEnrichments(deduped.map(primaryUrl).filter(Boolean));
  const expectedDuration =
    loaded.movie.runtime !== null && loaded.movie.runtime > 0 ? loaded.movie.runtime * 60 : null;
  const movieYear = loaded.movie.productionYear ?? null;
  const knownTitles = searchTerms.map(normalizeMovieTitle);

  const candidates: MatchExplainCandidate[] = [];
  for (const raw of deduped) {
    const url = primaryUrl(raw);
    const enriched = url ? enrichmentMap.get(urlIdentityHash(url)) : undefined;
    const item = hydrateWithEnrichment(raw, enriched);
    const edition = classifyLanguageEdition(item);
    const policyAllowed = isLanguageEditionVisible(edition, languagePolicy);
    const policyReason = explainLanguageRejection(edition, policyAllowed);
    const hasStream = [item.url_video, item.url_video_low, item.url_video_hd].some((u) =>
      isRenditionAllowed(u, true)
    );

    const enrichmentSummary = {
      cached: Boolean(enriched),
      sourceModule: enriched?.sourceModule ?? null,
      audioLanguage: enriched?.audioLanguage ?? item.audioLanguage ?? null,
      resolution:
        enriched?.width && enriched?.height ? `${enriched.width}x${enriched.height}` : null,
      audioDescription: Boolean(enriched?.audioDescription || edition.audioDescription),
      signLanguage: Boolean(enriched?.signLanguage || edition.signLanguage),
      originalVersion: Boolean(enriched?.originalVersion || edition.originalVersion),
      clearSpeech: Boolean(enriched?.clearSpeech || edition.clearSpeech),
      availableUntil: enriched?.availableUntil?.toISOString() ?? null,
    };

    if (!hasStream) {
      candidates.push({
        channel: item.channel,
        topic: item.topic,
        title: item.title,
        durationSeconds: item.duration,
        broadcastAt: item.filmlisteTimestamp,
        enrichment: enrichmentSummary,
        languagePolicy: {
          allowed: policyAllowed,
          audioEvidence: edition.audioEvidence,
          reason: policyReason,
        },
        matching: { matched: false, detail: "Kein zulässiger MP4-/HLS-Stream vorhanden" },
        verdict: "rejected",
        releaseTitle: null,
        rejectionStage: "stream",
        rejectionReason: "Kein zulässiger MP4-/HLS-Stream vorhanden",
      });
      continue;
    }

    const matched = await matchMovieItems([item], loaded.movie, minDurationSeconds, true);
    if (matched.length === 0 || !matched[0].identityVerified) {
      const parsedSource = movieSourceTitle(item.title);
      const durationCheck = verifiedDurationCheck(
        item.duration,
        expectedDuration,
        minDurationSeconds,
        movieTolerance
      );
      let reason = "Titel stimmt nicht ausreichend mit Film-Metadaten überein";
      const titleNorm = normalizeMovieTitle(parsedSource.title);
      if (
        knownTitles.includes(titleNorm) ||
        knownTitles.includes(normalizeMovieTitle(item.topic))
      ) {
        if (
          movieYear !== null &&
          parsedSource.year !== null &&
          Math.abs(parsedSource.year - movieYear) > movieYearTolerance
        ) {
          reason = `Erscheinungsjahr weicht ab (Quelle ${parsedSource.year} vs. Soll ${movieYear}, Toleranz ±${movieYearTolerance})`;
        } else if (!durationCheck.accepted) {
          reason = `Laufzeit außerhalb der Toleranz (Quelle ${Math.round(item.duration / 60)} min vs. Soll ${loaded.movie.runtime ?? "unbekannt"} min, Toleranz ${movieTolerance} %)`;
        } else {
          reason = "Kandidat verfehlte die Film-Identitätsprüfung";
        }
      }
      candidates.push({
        channel: item.channel,
        topic: item.topic,
        title: item.title,
        durationSeconds: item.duration,
        broadcastAt: item.filmlisteTimestamp,
        enrichment: enrichmentSummary,
        languagePolicy: {
          allowed: policyAllowed,
          audioEvidence: edition.audioEvidence,
          reason: policyReason,
        },
        matching: { matched: false, detail: reason },
        verdict: "rejected",
        releaseTitle: null,
        rejectionStage: "matching",
        rejectionReason: reason,
      });
      continue;
    }

    if (!policyAllowed) {
      candidates.push({
        channel: item.channel,
        topic: item.topic,
        title: item.title,
        durationSeconds: item.duration,
        broadcastAt: item.filmlisteTimestamp,
        enrichment: enrichmentSummary,
        languagePolicy: {
          allowed: false,
          audioEvidence: edition.audioEvidence,
          reason: policyReason,
        },
        matching: { matched: true, detail: `Film-Match (${matched[0].titleMatch})` },
        verdict: "rejected",
        releaseTitle: null,
        rejectionStage: "language_policy",
        rejectionReason: policyReason,
      });
      continue;
    }

    candidates.push({
      channel: item.channel,
      topic: item.topic,
      title: item.title,
      durationSeconds: item.duration,
      broadcastAt: item.filmlisteTimestamp,
      enrichment: enrichmentSummary,
      languagePolicy: { allowed: true, audioEvidence: edition.audioEvidence, reason: policyReason },
      matching: { matched: true, detail: `Film-Match (${matched[0].titleMatch})` },
      verdict: "matched",
      releaseTitle: previewReleaseTitle(
        loaded.movie.germanTitle || loaded.movie.title,
        movieYear ? String(movieYear) : "",
        item,
        edition
      ),
      rejectionStage: null,
      rejectionReason: null,
    });
  }

  return {
    query,
    target: {
      found: true,
      source: loaded.source,
      title: loaded.movie.germanTitle || loaded.movie.title,
      year: movieYear,
      runtimeMinutes: loaded.movie.runtime,
      aliases: loaded.aliases,
    },
    catalogueCount: deduped.length,
    matchedCount: candidates.filter((c) => c.verdict === "matched").length,
    rejectedCount: candidates.filter((c) => c.verdict === "rejected").length,
    candidates,
  };
}
