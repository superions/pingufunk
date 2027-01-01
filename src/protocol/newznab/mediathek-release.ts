import { getConfiguredLanguagePolicy, getSetting } from "@/lib/settings";
import type { ApiResultItem, MatchedEpisodeInfo, NewznabItem, TmdbMovieData } from "@/types";
import type { QualityPreference } from "./index";
import { generateRssItems, generateGenericRssItems, generateMatchedMovieRssItems } from "./index";
import { enrichTvMatches, enrichSourceAudio } from "@/sources/registry";
import { selectLanguageVariants } from "@/lib/language-editions";
import type { MovieMatchResult } from "@/matching/pipeline";
import type { HttpRequestBudget } from "@/lib/fetch-retry";

const VALID_QUALITIES: QualityPreference[] = ["all", "best", "1080p", "720p", "480p"];

/** Publishing policy and exact release dedupe, not a second identity matcher. */
export async function getQualityPreference(): Promise<QualityPreference> {
  const setting = await getSetting("download.quality");
  if (setting && VALID_QUALITIES.includes(setting as QualityPreference)) {
    return setting as QualityPreference;
  }
  return "all"; // Default to all qualities
}

export function dedupeNewznabItems(items: NewznabItem[]): NewznabItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    // Keep different URLs/qualities; remove only the same release emitted twice.
    const identity = JSON.stringify([item.guid.value, item.link, item.title]);
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

export async function getReleaseEditionOptions() {
  const [mkv, orig] = await Promise.all([
    getSetting("download.convertToMkv"),
    getSetting("download.includeOriginalAudio"),
  ]);
  return { dualAudioEnabled: (mkv ?? "true") !== "false" && orig === "true" };
}

/** Source proof precedes serialization; explicit searches and RSS retain their distinct policy. */
export async function assembleTvReleases(
  matches: MatchedEpisodeInfo[],
  budget: HttpRequestBudget,
  quality: QualityPreference
): Promise<NewznabItem[]> {
  const [policy, editionOptions] = await Promise.all([
    getConfiguredLanguagePolicy(),
    getReleaseEditionOptions(),
  ]);
  const enriched = await enrichTvMatches(matches, budget, policy, quality);
  return enriched.flatMap((info) => generateRssItems(info, quality, editionOptions));
}

export interface RecentMovieMatch {
  match: MovieMatchResult;
  movie: TmdbMovieData;
}

/** Exact matched owners survive source enrichment; conflicts are dropped before enrichment. */
export async function assembleRecentMovieReleases(
  matches: RecentMovieMatch[],
  budget: HttpRequestBudget,
  quality: QualityPreference
): Promise<NewznabItem[]> {
  const rawOwners = new Map<ApiResultItem, RecentMovieMatch[]>();
  for (const entry of matches)
    rawOwners.set(entry.match.item, [...(rawOwners.get(entry.match.item) ?? []), entry]);
  // Drop items whose monitored movie candidates all have proven year/runtime conflicts before
  // spending HTTP enrichment budget or letting conflicted items compete in selectLanguageVariants.
  const owners = new Map<ApiResultItem, RecentMovieMatch[]>();
  for (const [item, entries] of rawOwners) {
    if (entries.every(({ match }) => !match.identityVerified && Boolean(match.conflictReason))) {
      continue;
    }
    owners.set(item, entries);
  }
  if (owners.size === 0) return [];
  const editions = await enrichSourceAudio([...owners.keys()], budget);
  const editionOwners = new Map<ApiResultItem, RecentMovieMatch[]>();
  for (const [source, renditions] of editions)
    for (const item of renditions)
      editionOwners.set(
        item,
        owners.get(source)!.map((entry) => ({ ...entry, match: { ...entry.match, item } }))
      );
  const [policy, editionOptions] = await Promise.all([
    getConfiguredLanguagePolicy(),
    getReleaseEditionOptions(),
  ]);
  const selected = selectLanguageVariants([...editionOwners.keys()], policy);
  return dedupeNewznabItems(
    selected.flatMap((item) => {
      const entries = editionOwners.get(item)!;
      const verified = entries.filter(({ match }) => match.identityVerified);
      // Same-title remakes must not inherit whichever inventory entry was first.
      if (new Set(verified.map(({ movie }) => movie.tmdbId)).size !== 1)
        return generateGenericRssItems(item, quality, "movie", editionOptions);
      return generateMatchedMovieRssItems(
        verified[0].match,
        verified[0].movie,
        quality,
        editionOptions
      );
    })
  );
}

/** Match identity and current source editions are combined once before NZB/RSS serialization. */
export async function assembleMovieReleases(
  matchResults: MovieMatchResult[],
  movieData: TmdbMovieData,
  budget: HttpRequestBudget,
  quality: QualityPreference
): Promise<NewznabItem[]> {
  // Drop confirmed year/runtime conflicts before source enrichment and language-variant selection
  // so a conflicted clip can never consume budget or evict a valid edition sharing url_website.
  const eligibleMatches = matchResults.filter((match) => !match.conflictReason);
  if (eligibleMatches.length === 0) return [];
  // Generate RSS items using the same rendition setting used for matching.
  const editions = await enrichSourceAudio(
    eligibleMatches.map((match) => match.item),
    budget
  );
  const matchesByItem = new Map<ApiResultItem, (typeof eligibleMatches)[number]>();
  for (const match of eligibleMatches)
    for (const item of editions.get(match.item)!) matchesByItem.set(item, { ...match, item });
  const [policy, editionOptions] = await Promise.all([
    getConfiguredLanguagePolicy(),
    getReleaseEditionOptions(),
  ]);
  const selected = selectLanguageVariants([...matchesByItem.keys()], policy);
  return selected.flatMap((item) =>
    generateMatchedMovieRssItems(matchesByItem.get(item)!, movieData, quality, editionOptions)
  );
}

/** Text queries describe goals, not authoritative IDs, years or source language. */
export async function assembleGenericMovieReleases(
  candidates: ApiResultItem[],
  budget: HttpRequestBudget,
  quality: QualityPreference
): Promise<NewznabItem[]> {
  const editions = await enrichSourceAudio(candidates, budget);
  const [policy, editionOptions] = await Promise.all([
    getConfiguredLanguagePolicy(),
    getReleaseEditionOptions(),
  ]);
  const selected = selectLanguageVariants([...editions.values()].flat(), policy);
  return selected.flatMap((item) =>
    generateGenericRssItems(item, quality, "movie", editionOptions)
  );
}
