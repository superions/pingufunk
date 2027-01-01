import { z } from "zod";
import { fetchWithRetry, type HttpRequestBudget } from "@/lib/fetch-retry";
import { readBoundedProviderJson } from "@/lib/bounded-provider-json";
import { sourceInstant, type SourceAvailability } from "@/lib/content-dates";
import type { SourceSubtitleTrack } from "../types";
import { extractArdSubtitles, normalizeArdLanguage } from "./media";

const ARD_UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ARD_URI_ITEM_ID_RE = /^(?:crid|brid):\/\/\S+$/;
const ARD_UUID_ITEM_ID_RE = new RegExp(`^${ARD_UUID_PATTERN}(?:\\/[a-z][a-z0-9_-]{0,63})?$`, "i");
const ARD_RBB_ITEM_ID_RE = new RegExp(`^rbb_${ARD_UUID_PATTERN}(?:_[a-z0-9]{1,32})?$`, "i");

function isSupportedDecodedArdItemId(decoded: string): boolean {
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return false;
  return (
    ARD_URI_ITEM_ID_RE.test(decoded) ||
    ARD_UUID_ITEM_ID_RE.test(decoded) ||
    ARD_RBB_ITEM_ID_RE.test(decoded)
  );
}

const ARD_ALLOWED_WEBSITE_HOSTS = new Set([
  "www.ardmediathek.de",
  "ardmediathek.de",
  "classic.ardmediathek.de",
]);
const ARD_BENIGN_TRACKING_QUERY_KEYS = new Set([
  "at_medium",
  "at_campaign",
  "fbclid",
  "gclid",
  "wt_mc",
]);

function hasOnlyBenignArdQueryParams(searchParams: URLSearchParams): boolean {
  for (const key of searchParams.keys()) {
    const lower = key.toLowerCase();
    if (lower.startsWith("utm_") || ARD_BENIGN_TRACKING_QUERY_KEYS.has(lower)) continue;
    return false;
  }
  return true;
}

/**
 * Extract and validate the canonical ARD Mediathek item ID from a website URL.
 *
 * Accepts canonical unpadded base64url IDs encoding `crid://` or `brid://` URIs,
 * RFC 4122 UUIDs (with optional single edition suffix such as `/audiodeskription`,
 * `/gebaerdensprache`, or `/originalversion`), or `rbb_<uuid>` publication IDs.
 * Ignores benign marketing tracking query keys (`utm_*`) while rejecting semantic queries.
 */
export function ardVideoId(website: string): string | null {
  try {
    const url = new URL(website);
    if (
      url.protocol !== "https:" ||
      !ARD_ALLOWED_WEBSITE_HOSTS.has(url.hostname.toLowerCase()) ||
      url.port ||
      url.username ||
      url.password ||
      url.hash ||
      (url.search && !hasOnlyBenignArdQueryParams(url.searchParams))
    )
      return null;
    if (!url.pathname.startsWith("/video/")) return null;
    const id = url.pathname.split("/").filter(Boolean).at(-1);
    if (!id || !/^[A-Za-z0-9_-]{16,2048}$/.test(id)) return null;
    const decoded = Buffer.from(id, "base64url").toString("utf8");
    return isSupportedDecodedArdItemId(decoded) &&
      Buffer.from(decoded, "utf8").toString("base64url") === id
      ? id
      : null;
  } catch {
    return null;
  }
}

const mediaSchema = z.object({
  url: z.string().max(16_384),
  mimeType: z.string(),
  audios: z
    .array(z.object({ languageCode: z.string().max(35), kind: z.string().max(64) }))
    .max(16)
    .default([]),
  maxHResolutionPx: z.unknown().optional(),
  maxVResolutionPx: z.unknown().optional(),
});

const subtitleSourceSchema = z.object({
  kind: z.string().max(64).nullish(),
  url: z.string().max(16_384),
});

const subtitleSchema = z.object({
  kind: z.string().max(64).nullish(),
  languageCode: z.string().max(35).nullish(),
  sources: z.array(subtitleSourceSchema).max(16).default([]),
});

export type ArdMedia = z.infer<typeof mediaSchema> & { originalLanguage: string | null };

// Tolerant schema: availableTo, mediaCollection and block flags may be null/missing without crashing.
const widgetSchema = z.object({
  id: z.string().max(2048),
  type: z.literal("player_ondemand"),
  blockedByLoginOnly: z.boolean().nullish(),
  blockedByFsk: z.boolean().nullish(),
  geoblocked: z.boolean().nullish(),
  availableTo: z.string().nullish(),
  mediaCollection: z
    .object({
      embedded: z
        .object({
          meta: z.object({ ovLanguageCode: z.string().max(35).nullish() }).nullish(),
          subtitles: z.array(subtitleSchema).max(32).default([]),
          streams: z
            .array(
              z.object({
                kind: z.string().max(64).nullish(),
                media: z.array(mediaSchema).max(200).default([]),
              })
            )
            .max(16)
            .default([]),
        })
        .nullish(),
    })
    .nullish(),
});

export interface ArdSourceData {
  media: ArdMedia[];
  subtitleTracks: SourceSubtitleTrack[];
  availability: SourceAvailability;
  availableUntil: Date | null;
}

export type ArdSourceResult =
  { status: "ok"; data: ArdSourceData } | { status: "unavailable" } | { status: "invalid" };

/**
 * Query ARD Page-Gateway tolerantly, distinguishing active players (`ok`), explicit HTTP 404/410
 * or access-blocked players (`unavailable`, eligible for negative caching), and schema/ID
 * mismatches (`invalid`).
 */
export async function fetchArdSourceResult(
  id: string,
  budget: HttpRequestBudget,
  signal?: AbortSignal
): Promise<ArdSourceResult> {
  if (ardVideoId(`https://www.ardmediathek.de/video/${id}`) !== id)
    throw new Error("Invalid source identity");
  const response = await fetchWithRetry(
    `https://api.ardmediathek.de/page-gateway/pages/ard/item/${id}?embedded=true`,
    { headers: { Accept: "application/json" }, ...(signal ? { signal } : {}) },
    { requestBudget: budget, maxRetries: 0 }
  );
  if (response.status === 404 || response.status === 410) {
    void response.body?.cancel().catch(() => {});
    return { status: "unavailable" };
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Source evidence unavailable");
  }
  const page = z
    .object({ widgets: z.array(z.unknown()).max(64) })
    .safeParse(await readBoundedProviderJson(response, budget.deadlineAt, 1024 * 1024, signal));
  if (!page.success) return { status: "invalid" };

  const players = page.data.widgets.filter(
    (widget) =>
      widget && typeof widget === "object" && Reflect.get(widget, "type") === "player_ondemand"
  );
  if (players.length !== 1) return { status: "invalid" };

  const parsed = widgetSchema.safeParse(players[0]);
  if (!parsed.success) return { status: "invalid" };
  const player = parsed.data;
  if (player.id !== id) return { status: "invalid" };
  if (player.blockedByLoginOnly || player.blockedByFsk || player.geoblocked) {
    return { status: "unavailable" };
  }
  if (!player.mediaCollection?.embedded) return { status: "invalid" };

  const until = sourceInstant(player.availableTo);
  const originalLanguage = normalizeArdLanguage(
    player.mediaCollection.embedded.meta?.ovLanguageCode
  );
  const media = player.mediaCollection.embedded.streams
    .filter((stream) => stream.kind === "main")
    .flatMap((stream) => stream.media)
    .map((entry) => ({ ...entry, originalLanguage }));
  const subtitleTracks = extractArdSubtitles(player.mediaCollection.embedded.subtitles);

  return {
    status: "ok",
    data: {
      media,
      subtitleTracks,
      availableUntil: until !== null ? new Date(until * 1000) : null,
      availability:
        until === null || !media.length
          ? { state: "unknown" }
          : {
              state: "declared_rights",
              provenance: "ard_player",
              checkedAt: Date.now() / 1000,
              beginsAt: null,
              endsAt: until,
              urls: [...new Set(media.map((entry) => entry.url))],
            },
    },
  };
}

/** Query ARD Page-Gateway tolerantly (handles availableTo: null, mediaCollection: null, block flags). */
export async function getArdSource(
  id: string,
  budget: HttpRequestBudget,
  signal?: AbortSignal
): Promise<ArdSourceData | null> {
  const result = await fetchArdSourceResult(id, budget, signal);
  return result.status === "ok" ? result.data : null;
}
