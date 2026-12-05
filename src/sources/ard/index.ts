import { z } from "zod";
import { fetchWithRetry, HttpRequestBudget } from "@/lib/fetch-retry";
import { normalizeLanguageIso639_1 } from "@/lib/languages";
import { readBoundedProviderJson } from "@/lib/bounded-provider-json";
import {
  sourceInstant,
  sourceAvailabilityState,
  type SourceAvailability,
} from "@/lib/content-dates";
import type { ApiResultItem } from "@/types";
import type { SourceEnrichmentContext, SourceFacts, SourceModule } from "../types";
import { mediaSourceIdentity } from "../enrichment-store";

/** Syntax eligibility for ARD progressive MP4 URLs — no CDN host allowlists. */
export function isArdProgressiveMp4(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      /\.mp4$/i.test(url.pathname)
    );
  } catch {
    return false;
  }
}

/** Extract exact ARD Mediathek item ID (base64url-encoded crid://) from website URL. */
export function ardVideoId(website: string): string | null {
  try {
    const url = new URL(website);
    if (
      url.protocol !== "https:" ||
      url.hostname !== "www.ardmediathek.de" ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return null;
    if (!url.pathname.startsWith("/video/")) return null;
    const id = url.pathname.split("/").filter(Boolean).at(-1);
    if (!id || !/^[A-Za-z0-9_-]{16,2048}$/.test(id)) return null;
    const decoded = Buffer.from(id, "base64url").toString("utf8");
    return decoded.startsWith("crid://") && Buffer.from(decoded).toString("base64url") === id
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
  availability: SourceAvailability;
  availableUntil: Date | null;
}

function normalizeLanguage(value: string | null | undefined): string | null {
  if (
    !value ||
    !/^[a-z]{2,3}$/i.test(value) ||
    ["und", "mul", "zxx"].includes(value.toLowerCase())
  ) {
    return null;
  }
  const iso1 = normalizeLanguageIso639_1(value);
  return iso1 && iso1 !== "und" && iso1 !== "multi" ? iso1 : null;
}

function validDimension(width: unknown, height: unknown): { width: number; height: number } | null {
  if (
    typeof width === "number" &&
    typeof height === "number" &&
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    width > 0 &&
    height > 0 &&
    width <= 65_536 &&
    height <= 65_536
  ) {
    return { width, height };
  }
  return null;
}

/** Query ARD Page-Gateway tolerantly (handles availableTo: null, mediaCollection: null, block flags). */
export async function getArdSource(
  id: string,
  budget: HttpRequestBudget,
  signal?: AbortSignal
): Promise<ArdSourceData | null> {
  if (ardVideoId(`https://www.ardmediathek.de/video/${id}`) !== id)
    throw new Error("Invalid source identity");
  const response = await fetchWithRetry(
    `https://api.ardmediathek.de/page-gateway/pages/ard/item/${id}?embedded=true`,
    { headers: { Accept: "application/json" }, ...(signal ? { signal } : {}) },
    { requestBudget: budget, maxRetries: 0 }
  );
  if (response.status === 404 || response.status === 410) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Source evidence unavailable");
  }
  const page = z
    .object({ widgets: z.array(z.unknown()).max(64) })
    .safeParse(await readBoundedProviderJson(response, budget.deadlineAt, 1024 * 1024, signal));
  if (!page.success) return null;

  const players = page.data.widgets.filter(
    (widget) =>
      widget && typeof widget === "object" && Reflect.get(widget, "type") === "player_ondemand"
  );
  if (players.length !== 1) return null;

  const parsed = widgetSchema.safeParse(players[0]);
  if (!parsed.success) return null;
  const player = parsed.data;
  if (player.id !== id || player.blockedByLoginOnly || player.blockedByFsk || player.geoblocked)
    return null;
  if (!player.mediaCollection?.embedded) return null;

  const until = sourceInstant(player.availableTo);
  const originalLanguage = normalizeLanguage(player.mediaCollection.embedded.meta?.ovLanguageCode);
  const media = player.mediaCollection.embedded.streams
    .filter((stream) => stream.kind === "main")
    .flatMap((stream) => stream.media)
    .map((entry) => ({ ...entry, originalLanguage }));

  return {
    media,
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
  };
}

export async function getArdMedia(
  id: string,
  budget: HttpRequestBudget,
  signal?: AbortSignal
): Promise<ArdMedia[]> {
  const source = await getArdSource(id, budget, signal);
  return (
    source?.media.filter((entry) =>
      ["unknown", "rights_current"].includes(
        sourceAvailabilityState(source.availability, entry.url)
      )
    ) ?? []
  );
}

/**
 * Resolve audio edition for one exact ARD URL.
 * Separates standard, audio-description and speech-optimized tracks;
 * origLang=de on a German production is standard German, NOT OV.
 */
export function ardEdition(media: ArdMedia[], url: string) {
  const matches = media.filter((entry) => entry.url === url);
  if (
    !matches.length ||
    matches.some((entry) => entry.mimeType !== "video/mp4" || !entry.audios.length)
  )
    return null;
  const declarations = matches.flatMap((entry) =>
    entry.audios.map((audio) => ({
      language: normalizeLanguage(audio.languageCode),
      kind: audio.kind,
      originalLanguage: entry.originalLanguage,
    }))
  );
  if (
    declarations.some(
      (entry) =>
        !entry.language ||
        !["standard", "audio-description", "speech-optimized"].includes(entry.kind) ||
        JSON.stringify(entry) !== JSON.stringify(declarations[0])
    )
  )
    return null;
  const first = declarations[0];
  const isGermanProduction = first.originalLanguage === "de";
  return {
    audioLanguage: first.language!,
    // A German original production (origLang=de) is standard German audio, not an OV tag.
    originalVersion:
      first.originalLanguage === null || isGermanProduction
        ? false
        : first.originalLanguage === first.language,
    audioDescription: first.kind === "audio-description",
    clearSpeech: first.kind === "speech-optimized",
  };
}

export function ardDimensions(media: ArdMedia[], url: string) {
  const matches = media.filter((entry) => entry.url === url);
  const dims = matches
    .map((entry) => validDimension(entry.maxHResolutionPx, entry.maxVResolutionPx))
    .filter((entry): entry is { width: number; height: number } => entry !== null);
  if (!dims.length) return null;
  if (dims.some((entry) => entry.width !== dims[0].width || entry.height !== dims[0].height))
    return null;
  return dims[0];
}

export const ardSource: SourceModule = {
  id: "ard",
  name: "ARD Mediathek",
  description: "ARD-Verbund (Das Erste, BR, NDR, WDR, SWR, MDR, HR, RBB, SR, ONE)",
  supportsStreaming: false,
  matches(item: ApiResultItem): boolean {
    return ardVideoId(item.url_website) !== null;
  },
  async enrich(item: ApiResultItem, ctx: SourceEnrichmentContext): Promise<SourceFacts | null> {
    const id = ardVideoId(item.url_website);
    if (!id) return null;
    const budget = ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 5_000);
    const source = await getArdSource(id, budget, ctx.signal);
    if (!source) return null;
    const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
    const primaryUrl = urls.find((url) => ardEdition(source.media, url) !== null) ?? urls[0];
    if (!primaryUrl) return null;
    const edition = ardEdition(source.media, primaryUrl);
    const videoDimensions = urls
      .map((url) => {
        const dim = ardDimensions(source.media, url);
        return dim ? { url, ...dim } : null;
      })
      .filter((entry): entry is { url: string; width: number; height: number } => entry !== null);
    const primaryDim = videoDimensions.find((d) => d.url === primaryUrl) ?? videoDimensions[0];
    return {
      sourceModule: "ard",
      audioLanguage: edition?.audioLanguage ?? null,
      originalVersion: edition?.originalVersion ?? false,
      audioDescription: edition?.audioDescription ?? false,
      signLanguage: false,
      clearSpeech: edition?.clearSpeech ?? false,
      width: primaryDim?.width ?? null,
      height: primaryDim?.height ?? null,
      videoDimensions,
      availableUntil: source.availableUntil,
      sourceAvailability: source.availability,
      ...(edition?.audioLanguage === "de"
        ? {
            sourceAudioEvidence: {
              provider: "ard_media",
              videoId: id,
              language: "de",
              mediaIdentity: mediaSourceIdentity(primaryUrl),
            },
          }
        : {}),
      status: "ok",
    };
  },
  async enrichRenditions(
    item: ApiResultItem,
    ctx: SourceEnrichmentContext
  ): Promise<ApiResultItem[] | null> {
    const id = ardVideoId(item.url_website);
    if (!id) return null;
    const slots = ["url_video_hd", "url_video", "url_video_low"] as const;
    if (!slots.some((slot) => item[slot] && isArdProgressiveMp4(item[slot]))) return null;
    const budget = ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 5_000);
    const source = await getArdSource(id, budget, ctx.signal);
    if (!source) return null;
    const output: ApiResultItem[] = [];
    for (const slot of slots) {
      const url = item[slot];
      if (!url || !isArdProgressiveMp4(url)) continue;
      const edition = ardEdition(source.media, url);
      const dim = ardDimensions(source.media, url);
      if (!edition && !dim) continue;
      output.push({
        ...item,
        url_video_hd: slot === "url_video_hd" ? url : "",
        url_video: slot === "url_video" ? url : "",
        url_video_low: slot === "url_video_low" ? url : "",
        ...(edition
          ? {
              audioLanguage: edition.audioLanguage,
              originalVersion: edition.originalVersion,
              audioDescription: edition.audioDescription,
              clearSpeech: edition.clearSpeech,
              ...(edition.audioLanguage === "de"
                ? {
                    sourceAudioEvidence: {
                      provider: "ard_media" as const,
                      videoId: id,
                      language: "de",
                      mediaIdentity: mediaSourceIdentity(url),
                    },
                  }
                : {}),
            }
          : {}),
        ...(dim ? { sourceVideoDimensions: [{ url, ...dim }] } : {}),
        sourceAvailability: source.availability,
      });
    }
    return output.length ? output : null;
  },
  async isEnabled() {
    return true;
  },
  async getStatus() {
    return { enabled: true, healthy: true };
  },
};
