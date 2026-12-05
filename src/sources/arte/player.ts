import { z } from "zod";
import { fetchWithRetry, type HttpRequestBudget } from "@/lib/fetch-retry";
import { readBoundedProviderJson } from "@/lib/bounded-provider-json";
import {
  sourceInstant,
  sourceAvailabilityState,
  type SourceAvailability,
} from "@/lib/content-dates";
import { hasSharedTopicSeriesEvidence, isSharedSeriesTopic } from "@/lib/ruleset-identity";
import { stableUrlIdentity } from "@/lib/language-editions";
import { queryMediathekView, MEDIATHEK_VIEW_MAX_PAGE_SIZE } from "@/lib/mediathek-client";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import { mediaSourceIdentity } from "../enrichment-store";
import type { ApiResultItem, TvdbData } from "@/types";
import { arteVideoId, parseArteVersion } from "./hls";

export const artePlayerSchema = z.object({
  data: z.object({
    attributes: z.object({
      live: z.boolean().optional(),
      restriction: z
        .object({
          geoblocking: z.object({ restrictedArea: z.boolean().optional() }).optional(),
        })
        .optional(),
      rights: z.object({ begin: z.string().optional(), end: z.string().optional() }).optional(),
      metadata: z.object({
        providerId: z.string(),
        title: z.string(),
        subtitle: z.string().optional(),
        link: z.object({ url: z.string() }),
        duration: z.object({ seconds: z.number().positive().finite() }),
      }),
      streams: z
        .array(
          z.object({
            protocol: z.string(),
            url: z.string(),
            width: z.unknown().optional(),
            height: z.unknown().optional(),
            versions: z
              .array(z.object({ eStat: z.object({ ml5: z.string() }) }))
              .min(1)
              .max(8),
          })
        )
        .max(200),
    }),
  }),
});
const playerSchema = artePlayerSchema;

function extractCoordinates(title: string): string | null {
  const numbered =
    /\bS(\d{1,3})\s*E(\d{1,4})\b/i.exec(title) ??
    /\bStaffel\s+(\d{1,3})\s*[,/:–-]?\s*(?:Folge|Episode)\s+(\d{1,4})\b/i.exec(title);
  if (numbered) return `season:${Number(numbered[1])}:episode:${Number(numbered[2])}`;
  const part = /\((\d{1,4})\s*\/\s*(\d{1,4})\)/.exec(title);
  if (part && Number(part[1]) > 0 && Number(part[1]) <= Number(part[2]))
    return `part:${Number(part[1])}:total:${Number(part[2])}`;
  return null;
}

/** Resolve ARTE Player v2 editions for shared-topic series candidates. */
export async function resolveArteSeriesEditions(
  items: ApiResultItem[],
  show: TvdbData,
  budget: HttpRequestBudget
): Promise<ApiResultItem[] | null> {
  if (!Number.isSafeInteger(show.id) || show.id <= 0) return null;
  const groups = new Map<string, ApiResultItem[]>();
  const output: ApiResultItem[] = [];
  for (const item of items) {
    const id = arteVideoId(item.url_website);
    if (!id || !isSharedSeriesTopic(item.topic)) {
      output.push(item);
      continue;
    }
    if (!hasSharedTopicSeriesEvidence(item, show)) continue;
    groups.set(id, [...(groups.get(id) ?? []), item]);
  }
  try {
    for (const [id, candidates] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
      const response = await fetchWithRetry(
        `https://api.arte.tv/api/player/v2/config/de/${id}`,
        { headers: { Accept: "application/json" } },
        { requestBudget: budget }
      );
      if (response.status === 404 || response.status === 410) {
        void response.body?.cancel().catch(() => {});
        continue;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return null;
      }
      const {
        data: { attributes },
      } = playerSchema.parse(
        await readBoundedProviderJson(response, budget.deadlineAt, 1024 * 1024)
      );
      const { metadata, rights } = attributes;
      if (metadata.providerId !== id || arteVideoId(metadata.link.url) !== id) return null;
      if (attributes.live || attributes.restriction?.geoblocking?.restrictedArea) continue;
      const checkedAt = Date.now() / 1000;
      const beginsAt = sourceInstant(rights?.begin);
      const endsAt = sourceInstant(rights?.end);
      if (
        (rights?.begin !== undefined && beginsAt === null) ||
        (rights?.end !== undefined && endsAt === null) ||
        (beginsAt !== null && endsAt !== null && beginsAt > endsAt)
      ) {
        recordDecision("availability", "rights_conflict", "conflicting");
        return null;
      }
      const sourceAvailability: SourceAvailability =
        beginsAt === null && endsAt === null
          ? { state: "unknown" }
          : {
              state: "declared_rights",
              provenance: "arte_player",
              checkedAt,
              beginsAt,
              endsAt,
              urls: attributes.streams.map((s) => s.url),
            };
      const base = candidates[0];
      const titleParts = [metadata.title, metadata.subtitle].filter(Boolean).join(" - ");
      const baseCoord = extractCoordinates(base.title);
      const nextCoord = extractCoordinates(titleParts);
      if (baseCoord && nextCoord && baseCoord !== nextCoord) continue;

      const byUrl = new Map<string, ApiResultItem>();
      for (const stream of attributes.streams) {
        if (sourceAvailabilityState(sourceAvailability, stream.url) === "expired") continue;
        const version = parseArteVersion(stream.versions[0].eStat.ml5);
        if (!version?.audioLanguage) continue;
        const key = stableUrlIdentity(stream.url);
        const dim =
          typeof stream.width === "number" &&
          typeof stream.height === "number" &&
          stream.width > 0 &&
          stream.height > 0
            ? [{ url: stream.url, width: stream.width, height: stream.height }]
            : undefined;
        byUrl.set(key, {
          ...base,
          title: titleParts || base.title,
          duration: Math.round(metadata.duration.seconds),
          url_website: metadata.link.url,
          url_video: stream.url,
          url_video_hd: "",
          url_video_low: "",
          audioLanguage: version.audioLanguage,
          subtitleLanguage: version.subtitleLanguage,
          originalVersion: version.originalVersion,
          audioDescription: version.audioDescription,
          arteVerifiedVideoId: id,
          sourceAvailability,
          ...(dim ? { sourceVideoDimensions: dim } : {}),
          ...(version.audioLanguage === "de"
            ? {
                sourceAudioEvidence: {
                  provider: "arte_hbbtv",
                  videoId: id,
                  language: "de",
                  mediaIdentity: mediaSourceIdentity(stream.url),
                },
              }
            : {}),
        });
      }
      if (byUrl.size > 0) {
        output.push(...byUrl.values());
      } else {
        output.push(...candidates);
      }
    }
    return output;
  } catch {
    return null;
  }
}

/** Query supplementary ARTE titles for shared-topic series when catalogue rows are French-only. */
export async function findArteCatalogueEditions(
  items: ApiResultItem[],
  budget: HttpRequestBudget
): Promise<ApiResultItem[] | null> {
  const needsLookup = items.filter((item) => {
    const id = arteVideoId(item.url_website);
    return id && isSharedSeriesTopic(item.topic) && /\/fr\/videos\//i.test(item.url_website);
  });
  if (!needsLookup.length) return items;
  const titles = [...new Set(needsLookup.map((item) => item.title.trim()).filter(Boolean))].slice(
    0,
    5
  );
  const extra: ApiResultItem[] = [];
  for (const title of titles) {
    const page = await queryMediathekView(
      [{ fields: ["title"], query: title }],
      MEDIATHEK_VIEW_MAX_PAGE_SIZE,
      { requestBudget: budget }
    );
    if (page === null) return null;
    extra.push(...page);
  }
  return [...items, ...extra];
}
