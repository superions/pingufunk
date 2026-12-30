import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { getCatalogueStore } from "@/catalogue/store";
import { catalogueEntryToApiItem } from "@/catalogue/types";
import { hasSharedTopicSeriesEvidence } from "@/lib/ruleset-identity";
import { loadReadOnlySeries } from "@/matching/explain-series";
import { evaluateRulesetDraftBatch } from "@/matching/ruleset-dry-run";
import {
  rulesetSuggestSchema,
  rulesetTestSchema,
  type RulesetTestDraft,
} from "@/matching/ruleset-eval";
import {
  deriveMinimumDurationMinutes,
  deriveMinimumDurationMinutesFromItems,
} from "@/matching/ruleset-generator";
import {
  detectMatchingStrategy,
  findBestMatchingTopic,
  generateRegexPatterns,
} from "@/matching/ruleset-pattern-analyzer";
import { normalizeMatchText } from "@/matching/title-normalize";
import type { ApiResultItem, TvdbData } from "@/types";

const MAX_SUGGEST_SCAN = 50;
const MAX_SUGGEST_PREVIEW = 25;

function pickMostFrequentTopic(items: readonly ApiResultItem[], query: string): string | null {
  const normalizedQuery = normalizeMatchText(query);
  const counts = new Map<string, { display: string; count: number }>();
  for (const item of items) {
    const key = normalizeMatchText(item.topic);
    if (!key) continue;
    if (key === normalizedQuery) return item.topic;
    const prev = counts.get(key);
    counts.set(key, { display: prev?.display ?? item.topic, count: (prev?.count ?? 0) + 1 });
  }
  let best: { display: string; count: number } | null = null;
  for (const entry of counts.values()) {
    if (!best || entry.count > best.count) best = entry;
  }
  return best?.display ?? null;
}

async function searchTopicItems(query: string): Promise<ApiResultItem[]> {
  const entries = await getCatalogueStore().search({
    queries: [{ fields: ["topic"], query }],
    limit: MAX_SUGGEST_SCAN,
    sortBy: "broadcastAt",
    sortOrder: "desc",
  });
  return entries.map(catalogueEntryToApiItem);
}

/**
 * Zero-write ruleset auto-suggestion endpoint.
 * Analyzes local CatalogueStore samples via `ruleset-pattern-analyzer.ts` and returns a
 * tested draft ready for editing or saving — performs 0 DB writes even when writes are enabled,
 * and operates cleanly under `PINGUFUNK_WRITES_ENABLED=0`.
 */
export const POST = withApiHandler(
  {
    scope: "Rulesets",
    csrf: true,
    requireWrites: false,
    bodySchema: rulesetSuggestSchema,
    errorMessage: "Ruleset-Vorschlag konnte nicht erstellt werden.",
  },
  async ({ body }) => {
    const loadedSeries = body.tvdbId ? await loadReadOnlySeries(body.tvdbId) : null;
    const show: TvdbData | null = loadedSeries?.show ?? null;

    const searchQueries: string[] = [];
    for (const candidate of [
      body.topic,
      body.germanName,
      body.showName,
      show?.germanName,
      show?.name,
    ]) {
      const trimmed = candidate?.trim();
      if (trimmed && !searchQueries.includes(trimmed)) searchQueries.push(trimmed);
    }

    let items: ApiResultItem[] = [];
    let matchedQuery = searchQueries[0] ?? "";
    for (const query of searchQueries) {
      const found = await searchTopicItems(query);
      if (found.length > 0) {
        items = found;
        matchedQuery = query;
        break;
      }
    }

    if (items.length === 0) {
      return NextResponse.json({
        found: false,
        suggestion: null,
        preview: null,
        message: "Keine passenden Katalogeinträge für eine Muster-Analyse gefunden.",
      });
    }

    let resolvedTopic: string | null = null;
    if (body.topic) {
      const wantedKey = normalizeMatchText(body.topic);
      resolvedTopic =
        items.find((item) => normalizeMatchText(item.topic) === wantedKey)?.topic ?? body.topic;
    } else if (show) {
      resolvedTopic = findBestMatchingTopic(items, show);
    }
    resolvedTopic ??= pickMostFrequentTopic(items, matchedQuery);

    if (!resolvedTopic) {
      return NextResponse.json({
        found: false,
        suggestion: null,
        preview: null,
        message: "Kein eindeutiges Mediathek-Topic für diese Serie ermittelbar.",
      });
    }

    const topicKey = normalizeMatchText(resolvedTopic);
    const topicItems = items.filter(
      (item) =>
        normalizeMatchText(item.topic) === topicKey &&
        (!show || hasSharedTopicSeriesEvidence(item, show))
    );
    const analysisItems = topicItems.length > 0 ? topicItems : items;

    const strategy = detectMatchingStrategy(analysisItems, resolvedTopic);
    const patterns = generateRegexPatterns(analysisItems, strategy, resolvedTopic);
    const minDurationMinutes = show
      ? deriveMinimumDurationMinutes(show)
      : deriveMinimumDurationMinutesFromItems(analysisItems);

    const parsedTitleRules = (() => {
      try {
        const parsed: unknown = JSON.parse(patterns.titleRegexRules);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    })();

    const draft: RulesetTestDraft = rulesetTestSchema.parse({
      topic: resolvedTopic,
      ...(body.tvdbId ? { tvdbId: body.tvdbId } : {}),
      priority: 0,
      matchingStrategy: strategy,
      filters: [{ attribute: "duration", type: "GreaterThan", value: String(minDurationMinutes) }],
      seasonRegex: patterns.seasonRegex,
      episodeRegex: patterns.episodeRegex,
      seasonOffset: 0,
      episodeOffset: 0,
      staticSeason: null,
      seasonMap: {},
      extractField: "title",
      titleRegexRules: parsedTitleRules,
    });

    const preview = await evaluateRulesetDraftBatch(
      analysisItems.slice(0, MAX_SUGGEST_PREVIEW),
      draft,
      show
    );

    return NextResponse.json({
      found: true,
      suggestion: {
        topic: draft.topic,
        tvdbId: body.tvdbId ?? show?.id ?? null,
        showName: body.showName ?? show?.name ?? draft.topic,
        germanName: body.germanName ?? show?.germanName ?? null,
        priority: draft.priority,
        matchingStrategy: draft.matchingStrategy,
        filters: draft.filters,
        seasonRegex: draft.seasonRegex,
        episodeRegex: draft.episodeRegex,
        seasonOffset: draft.seasonOffset,
        episodeOffset: draft.episodeOffset,
        staticSeason: draft.staticSeason,
        seasonMap: draft.seasonMap,
        extractField: draft.extractField,
        titleRegexRules: draft.titleRegexRules,
      },
      preview,
    });
  }
);
