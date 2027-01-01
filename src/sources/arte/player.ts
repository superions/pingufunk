import { z } from "zod";
import { fetchWithRetry } from "@/lib/fetch-retry";
import type { RequestBudgetLike } from "@/types/budget";
import { readBoundedProviderJson } from "@/lib/bounded-provider-json";
import {
  sourceInstant,
  sourceAvailabilityState,
  type SourceAvailability,
} from "@/lib/content-dates";
import { hasSharedTopicSeriesEvidence, isSharedSeriesTopic } from "@/lib/ruleset-identity";
import { stableUrlIdentity } from "@/lib/language-editions";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { lookupLanguage, normalizeLanguageIso639_2 } from "@/lib/languages";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import { mediaSourceIdentity } from "../enrichment-store";
import type { ApiResultItem, TvdbData } from "@/types";
import type { SourceAudioTrack } from "../types";
import { arteVideoId, isArteProgressiveUrl, parseArteVersion } from "./hls";

const ARTE_CONFIG_LANGUAGES = new Set(["de", "fr", "en", "es", "it", "pl"]);

/** Derive ARTE Player v2 config locale from an `arte.tv/<lang>/videos/...` URL (defaults to `"de"`). */
export function arteConfigLanguage(websiteUrl?: string): string {
  if (!websiteUrl) return "de";
  try {
    const url = new URL(websiteUrl);
    if (url.hostname !== "arte.tv" && !url.hostname.endsWith(".arte.tv")) return "de";
    const match = /^\/([a-z]{2})\/videos\//i.exec(url.pathname);
    const lang = match?.[1]?.toLowerCase();
    return lang && ARTE_CONFIG_LANGUAGES.has(lang) ? lang : "de";
  } catch {
    return "de";
  }
}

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

export interface ArteRightsAvailability {
  availableUntil: Date | null;
  sourceAvailability?: SourceAvailability;
  geoblocked: boolean;
  expired: boolean;
  secondaryMp4Track: SourceAudioTrack | null;
}

/** Pick the smallest verified non-German progressive OV MP4 stream for dual-audio MKV muxing. */
function pickSmallestArteOvMp4(
  streams: ReadonlyArray<{
    url: string;
    width?: unknown;
    height?: unknown;
    versions: ReadonlyArray<{ eStat: { ml5: string } }>;
  }>,
  primaryUrls: readonly string[]
): SourceAudioTrack | null {
  const primaryIds = new Set(primaryUrls.map((u) => stableUrlIdentity(u)));
  const candidates: Array<{ url: string; lang2: string; area: number; label: string }> = [];

  for (const stream of streams) {
    if (!isArteProgressiveUrl(stream.url)) continue;
    if (primaryIds.has(stableUrlIdentity(stream.url))) continue;
    const version = parseArteVersion(stream.versions[0]?.eStat.ml5 ?? "");
    if (!version?.audioLanguage || !version.originalVersion || version.audioDescription) continue;
    if (isGermanLanguageCode(version.audioLanguage)) continue;
    const lang2 = normalizeLanguageIso639_2(version.audioLanguage);
    if (!lang2 || lang2 === "deu" || lang2 === "mul" || lang2 === "und") continue;
    const w = typeof stream.width === "number" && stream.width > 0 ? stream.width : 1920;
    const h = typeof stream.height === "number" && stream.height > 0 ? stream.height : 1080;
    const entry = lookupLanguage(version.audioLanguage);
    candidates.push({
      url: stream.url,
      lang2,
      area: w * h,
      label: entry ? `Originalton (${entry.germanName})` : `Originalton (${lang2.toUpperCase()})`,
    });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.area - b.area || a.url.localeCompare(b.url));
  const smallest = candidates[0];
  return {
    language: smallest.lang2,
    kind: "original",
    url: smallest.url,
    label: smallest.label,
  };
}

/**
 * Best-effort ARTE Player v2 rights, geoblock, and optional progressive OV lookup.
 * Strictly error-isolated: HTTP errors, schema mismatches, or exhausted budgets return `null`
 * so already-verified stream facts are never discarded.
 */
export async function fetchArteRightsAvailability(
  id: string,
  urls: readonly string[],
  budget: RequestBudgetLike,
  signal?: AbortSignal,
  configLang = "de"
): Promise<ArteRightsAvailability | null> {
  if (signal?.aborted || Date.now() >= budget.deadlineAt) return null;
  const safeLang = ARTE_CONFIG_LANGUAGES.has(configLang) ? configLang : "de";
  try {
    const response = await fetchWithRetry(
      `https://api.arte.tv/api/player/v2/config/${safeLang}/${id}`,
      { headers: { Accept: "application/json" }, ...(signal ? { signal } : {}) },
      { requestBudget: budget, maxRetries: 0 }
    );
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    const parsed = playerSchema.safeParse(
      await readBoundedProviderJson(response, budget.deadlineAt, 1024 * 1024, signal)
    );
    if (!parsed.success) return null;
    const attrs = parsed.data.data.attributes;
    if (attrs.metadata.providerId !== id) return null;
    const geoblocked = Boolean(attrs.restriction?.geoblocking?.restrictedArea);
    const beginsAt = sourceInstant(attrs.rights?.begin);
    const endsAt = sourceInstant(attrs.rights?.end);
    const invalidRights =
      (attrs.rights?.begin !== undefined && beginsAt === null) ||
      (attrs.rights?.end !== undefined && endsAt === null) ||
      (beginsAt !== null && endsAt !== null && beginsAt > endsAt);
    const hasRights = !invalidRights && (beginsAt !== null || endsAt !== null);
    const nowSec = Date.now() / 1000;
    const expired = hasRights && endsAt !== null && endsAt <= nowSec;
    const secondaryMp4Track = pickSmallestArteOvMp4(attrs.streams, urls);

    if (!geoblocked && !hasRights && !secondaryMp4Track) return null;
    return {
      availableUntil: hasRights && endsAt !== null ? new Date(endsAt * 1000) : null,
      ...(hasRights
        ? {
            sourceAvailability: {
              state: "declared_rights" as const,
              provenance: "arte_player" as const,
              checkedAt: nowSec,
              beginsAt,
              endsAt,
              urls: [...urls],
            },
          }
        : {}),
      geoblocked,
      expired,
      secondaryMp4Track,
    };
  } catch {
    return null;
  }
}

/** Resolve ARTE Player v2 editions for shared-topic series candidates. */
export async function resolveArteSeriesEditions(
  items: ApiResultItem[],
  show: TvdbData,
  budget: RequestBudgetLike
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
          verifiedProviderItemId: { sourceModule: "arte", id },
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
