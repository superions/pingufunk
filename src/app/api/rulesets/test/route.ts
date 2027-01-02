import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { prisma } from "@/lib/db";
import { getCatalogueStore } from "@/catalogue/store";
import { catalogueEntryToApiItem } from "@/catalogue/types";
import {
  evaluateRulesetDraftAgainstItem,
  rulesetTestSchema,
  type RulesetDryRunCandidate,
} from "@/matching/ruleset-eval";
import { detectMatchingStrategy, generateRegexPatterns } from "@/matching/ruleset-pattern-analyzer";
import { normalizeMatchText } from "@/matching/title-normalize";

const MAX_DRY_RUN_CANDIDATES = 25;
const MAX_SUGGEST_CANDIDATES = 50;
const MAX_SNAPSHOT_EPISODES = 1000;

const rulesetSuggestSchema = z
  .object({
    mode: z.literal("suggest"),
    topic: z.string().trim().min(1, "Topic erforderlich").max(300),
  })
  .strict();

const rulesetTestRequestSchema = z.union([rulesetSuggestSchema, rulesetTestSchema]);

interface LocalEpisodeRow {
  seasonNumber: number;
  episodeNumber: number;
  absoluteEpisodeNumber: number | null;
  title: string;
  airDate: string | null;
}

function formatEpisodeLabel(ep: LocalEpisodeRow): string {
  const code = `S${String(ep.seasonNumber).padStart(2, "0")}E${String(ep.episodeNumber).padStart(2, "0")}`;
  return ep.title ? `${code} – ${ep.title}` : code;
}

function resolveSnapshotEpisode(
  candidate: RulesetDryRunCandidate,
  episodes: readonly LocalEpisodeRow[],
  strategy: string,
  episodesTruncated: boolean
): string | null {
  if (!candidate.matched || episodes.length === 0) return null;
  if (candidate.season !== null && candidate.episode !== null) {
    const exact = episodes.find(
      (ep) => ep.seasonNumber === candidate.season && ep.episodeNumber === candidate.episode
    );
    return exact ? formatEpisodeLabel(exact) : null;
  }
  if (candidate.absoluteEpisode !== null) {
    const explicit = episodes.filter(
      (ep) => ep.absoluteEpisodeNumber === candidate.absoluteEpisode
    );
    if (explicit.length === 1) return formatEpisodeLabel(explicit[0]!);
    if (explicit.length > 1) return null;
    if (
      episodesTruncated ||
      episodes.some(
        (ep) => typeof ep.absoluteEpisodeNumber === "number" && ep.absoluteEpisodeNumber > 0
      )
    ) {
      return null;
    }
    const ordered = [...episodes]
      .filter((ep) => ep.seasonNumber > 0 && ep.episodeNumber > 0)
      .sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
    const fallback = ordered[candidate.absoluteEpisode - 1];
    return fallback ? formatEpisodeLabel(fallback) : null;
  }
  if (candidate.extractedAirDate) {
    const byDate = episodes.filter((ep) => ep.airDate === candidate.extractedAirDate);
    return byDate.length === 1 ? formatEpisodeLabel(byDate[0]!) : null;
  }
  if (candidate.extractedTitle) {
    const normExtracted = normalizeMatchText(candidate.extractedTitle);
    if (!normExtracted) return null;
    const exactMatches = episodes.filter((ep) => normalizeMatchText(ep.title) === normExtracted);
    if (exactMatches.length === 1) return formatEpisodeLabel(exactMatches[0]!);
    if (exactMatches.length > 1 || strategy === "ItemTitleExact") return null;
    // Fail closed on short/ambiguous substrings so unrelated titles never resolve arbitrarily.
    if (normExtracted.length < 4) return null;
    const includesMatches = episodes.filter((ep) => {
      const normEp = normalizeMatchText(ep.title);
      return (
        normEp.length >= 4 && (normExtracted.includes(normEp) || normEp.includes(normExtracted))
      );
    });
    return includesMatches.length === 1 ? formatEpisodeLabel(includesMatches[0]!) : null;
  }
  return null;
}

/**
 * Zero-write ruleset dry-run & pattern suggestion against local CatalogueStore entries.
 * Protected by CSRF guard and src/proxy.ts auth; runs cleanly even in maintenance mode.
 */
export const POST = withApiHandler(
  {
    scope: "Rulesets",
    csrf: true,
    bodySchema: rulesetTestRequestSchema,
    errorMessage: "Katalog-Test konnte nicht ausgeführt werden.",
  },
  async ({ body }) => {
    if ("mode" in body) {
      const entries = await getCatalogueStore().search({
        queries: [{ fields: ["topic"], query: body.topic }],
        limit: MAX_SUGGEST_CANDIDATES,
        sortBy: "broadcastAt",
        sortOrder: "desc",
      });
      const items = entries.map(catalogueEntryToApiItem);
      const exactItems = items.filter(
        (item) => item.topic.trim().toLowerCase() === body.topic.trim().toLowerCase()
      );
      const sample = exactItems.length > 0 ? exactItems : items;
      const effectiveTopic = sample[0]?.topic ?? body.topic;
      const matchingStrategy = detectMatchingStrategy(sample, effectiveTopic);
      const patterns = generateRegexPatterns(sample, matchingStrategy, effectiveTopic);
      return NextResponse.json({
        topic: effectiveTopic,
        sampleCount: sample.length,
        matchingStrategy,
        seasonRegex: patterns.seasonRegex,
        episodeRegex: patterns.episodeRegex,
        titleRegexRules: patterns.titleRegexRules,
      });
    }

    const draft = body;
    const entries = await getCatalogueStore().search({
      queries: [{ fields: ["topic"], query: draft.topic }],
      limit: MAX_DRY_RUN_CANDIDATES,
      sortBy: "broadcastAt",
      sortOrder: "desc",
    });

    const rawLocalEpisodes: LocalEpisodeRow[] = draft.tvdbId
      ? await prisma.arrEpisode
          .findMany({
            where: { seriesTvdbId: draft.tvdbId },
            orderBy: [{ seasonNumber: "desc" }, { episodeNumber: "desc" }],
            select: {
              seasonNumber: true,
              episodeNumber: true,
              absoluteEpisodeNumber: true,
              title: true,
              airDate: true,
            },
            take: MAX_SNAPSHOT_EPISODES + 1,
          })
          .catch(() => [])
      : [];
    const episodesTruncated = rawLocalEpisodes.length > MAX_SNAPSHOT_EPISODES;
    const localEpisodes = episodesTruncated
      ? rawLocalEpisodes.slice(0, MAX_SNAPSHOT_EPISODES)
      : rawLocalEpisodes;

    const candidates = entries.map((entry) => {
      const evaluated = evaluateRulesetDraftAgainstItem(catalogueEntryToApiItem(entry), draft);
      const resolvedEpisode = resolveSnapshotEpisode(
        evaluated,
        localEpisodes,
        draft.matchingStrategy,
        episodesTruncated
      );
      return resolvedEpisode ? { ...evaluated, resolvedEpisode } : evaluated;
    });
    const matchedCount = candidates.filter((c) => c.matched).length;

    return NextResponse.json({
      topic: draft.topic,
      totalEvaluated: candidates.length,
      matchedCount,
      rejectedCount: candidates.length - matchedCount,
      candidates,
    });
  }
);
