import { sourceDay } from "./content-dates.ts";
import {
  YOUTUBE_PAGE_SIZE,
  YOUTUBE_REGISTRY_BYTES,
  YoutubeCatalogueDataError,
  youtubeChannelId,
  youtubeIndexRowSchema,
  youtubeInspectionSchema,
  youtubeLocalRegistrySchema,
  youtubeMappingKey,
  youtubePlaylistId,
  youtubeRegistrySchema,
  youtubeSnapshotSchema,
  youtubeVideoId,
  type YoutubeChannel,
  type YoutubeIndexRow,
  type YoutubeInput,
  type YoutubeMapping,
  type YoutubeRegistry,
  type YoutubeSave,
  type YoutubeSnapshot,
} from "./youtube-catalogue-schemas.ts";

export {
  YOUTUBE_ENABLED_KEY,
  YOUTUBE_INDEX_BYTES,
  YOUTUBE_INDEX_KEY,
  YOUTUBE_REFRESH_MS,
  YOUTUBE_REGISTRY_BYTES,
  YOUTUBE_REGISTRY_KEY,
  YoutubeCatalogueDataError,
  changeYoutubeTarget,
  youtubeChannelId,
  youtubeIndexRowSchema,
  youtubeInspectionSchema,
  youtubeLocalRegistrySchema,
  youtubeMappingKey,
  youtubePageSchema,
  youtubePlaylistId,
  youtubeRegistrySchema,
  youtubeSaveSchema,
  youtubeScanSchema,
  youtubeSnapshotSchema,
  youtubeVideoId,
  type YoutubeChannel,
  type YoutubeIdentity,
  type YoutubeIndexRow,
  type YoutubeInput,
  type YoutubeMapping,
  type YoutubeRegistry,
  type YoutubeSave,
  type YoutubeScanState,
  type YoutubeSnapshot,
} from "./youtube-catalogue-schemas.ts";

/** Parse a persisted `Config["internal.youtube.registry.v1"]` JSON value strictly. */
export function parsePersistedYoutubeRegistry(raw: string): YoutubeRegistry | null {
  if (new TextEncoder().encode(raw).byteLength > YOUTUBE_REGISTRY_BYTES) return null;
  try {
    const parsed = youtubeLocalRegistrySchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.registry : null;
  } catch {
    return null;
  }
}

/** Local rows override the same seed identity. New seeds never activate themselves. */
export function mergeYoutubeRegistry(
  seed: YoutubeRegistry,
  local: YoutubeRegistry | null
): YoutubeRegistry {
  const channels = new Map(seed.channels.map((row) => [row.id, { ...row, enabled: false }]));
  const mappings = new Map(
    seed.programMappings.map((row) => [youtubeMappingKey(row), { ...row, enabled: false }])
  );
  for (const row of local?.channels ?? []) channels.set(row.id, row);
  for (const row of local?.programMappings ?? []) {
    const preset = mappings.get(youtubeMappingKey(row));
    mappings.set(
      youtubeMappingKey(row),
      preset?.targetId === row.targetId ? { ...preset, ...row } : row
    );
  }
  return youtubeRegistrySchema.parse({
    version: 1,
    channels: [...channels.values()],
    programMappings: [...mappings.values()],
  });
}

/** URLs are input aids; no credentials, redirects, arbitrary hosts or extractor options. */
export function youtubeInput(value: string): YoutubeInput {
  if (value.length > 256 || /[\s\x00-\x1f\x7f]/.test(value))
    throw new Error("Ungültige YouTube-Adresse.");
  if (youtubeChannelId.safeParse(value).success)
    return { kind: "channel", id: value, url: `https://www.youtube.com/channel/${value}` };
  if (youtubePlaylistId.safeParse(value).success)
    return { kind: "series", id: value, url: `https://www.youtube.com/playlist?list=${value}` };
  if (youtubeVideoId.safeParse(value).success)
    return { kind: "movie", id: value, url: `https://www.youtube.com/watch?v=${value}` };
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    !["www.youtube.com", "youtube.com", "youtu.be"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.port ||
    url.hash
  )
    throw new Error("Nur kanonische HTTPS-Adressen von YouTube sind erlaubt.");
  const keys = [...url.searchParams.keys()];
  if (new Set(keys).size !== keys.length) throw new Error("Doppelte YouTube-Parameter.");
  if (
    url.hostname === "youtu.be" &&
    !keys.length &&
    youtubeVideoId.safeParse(url.pathname.slice(1)).success
  )
    return youtubeInput(url.pathname.slice(1));
  if (url.hostname === "youtu.be") throw new Error("Ungültige Video-Adresse.");
  if (url.pathname === "/playlist" && keys.length === 1 && keys[0] === "list")
    return youtubeInput(youtubePlaylistId.parse(url.searchParams.get("list")));
  if (url.pathname === "/watch" && keys.length === 1 && keys[0] === "v")
    return youtubeInput(youtubeVideoId.parse(url.searchParams.get("v")));
  if (!keys.length && url.pathname.startsWith("/channel/"))
    return youtubeInput(youtubeChannelId.parse(url.pathname.slice(9)));
  if (!keys.length && /^\/@[A-Za-z0-9_.-]{3,30}$/.test(url.pathname))
    return { kind: "channel", id: url.pathname, url: `https://www.youtube.com${url.pathname}` };
  throw new Error("Eine Kanal-, Playlist- oder Video-Adresse eingeben.");
}

function metadataObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new YoutubeCatalogueDataError("invalid_row");
  return value as Record<string, unknown>;
}

function metadataText(value: unknown, limit: number): string {
  return typeof value === "string" &&
    value.length <= limit &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)
    ? value
    : "";
}

/** Pure metadata projection; no provider I/O, persistence, canonical episode or media claim. */
export function normalizeYoutubeInspection(raw: unknown, input: YoutubeInput) {
  const row = metadataObject(raw);
  const channel = youtubeChannelId.safeParse(row.channel_id);
  if (!channel.success) throw new YoutubeCatalogueDataError("missing_id");
  if (
    (input.kind === "channel" && !input.id.startsWith("/@") && channel.data !== input.id) ||
    (input.kind !== "channel" && row.id !== input.id)
  )
    throw new YoutubeCatalogueDataError("invalid_row");
  return youtubeInspectionSchema.parse({
    kind: input.kind,
    sourceId: input.kind === "channel" ? channel.data : input.id,
    channelId: channel.data,
    channelName: metadataText(row.channel, 160),
    name: input.kind === "channel" ? metadataText(row.channel, 160) : metadataText(row.title, 160),
  });
}

function unavailableYoutubeRow(row: Record<string, unknown>): boolean {
  return (
    ["private", "unavailable", "needs_auth", "subscriber_only", "premium_only"].includes(
      String(row.availability)
    ) || ["[Private video]", "[Deleted video]", "[Unavailable video]"].includes(String(row.title))
  );
}

export function normalizeYoutubePage(
  raw: unknown,
  mapping: YoutubeMapping,
  channel: YoutubeChannel,
  indexedAt: number
): YoutubeIndexRow[] {
  const result = metadataObject(raw);
  if (result.id !== mapping.sourceId) throw new YoutubeCatalogueDataError("invalid_row");
  if (
    result.channel_id !== channel.id &&
    !(mapping.kind === "movie" && result.channel_id == null && unavailableYoutubeRow(result))
  )
    throw new YoutubeCatalogueDataError("foreign_uploader");
  const entries = mapping.kind === "movie" ? [result] : result.entries;
  if (!Array.isArray(entries) || entries.length > YOUTUBE_PAGE_SIZE)
    throw new YoutubeCatalogueDataError("invalid_row");
  return entries.map((value) => {
    const row = metadataObject(value);
    const id = youtubeVideoId.safeParse(row.id);
    const unavailable = unavailableYoutubeRow(row);
    if (row.channel_id !== undefined && row.channel_id !== null && row.channel_id !== channel.id)
      throw new YoutubeCatalogueDataError("foreign_uploader");
    if (unavailable)
      return {
        videoId: id.success ? id.data : null,
        ...(id.success ? { firstSeenAt: indexedAt } : {}),
        channelId: null,
        mappingKey: youtubeMappingKey(mapping),
        availability: "unavailable",
        content: null,
      };
    if (!id.success) throw new YoutubeCatalogueDataError("missing_id");
    if (!youtubeChannelId.safeParse(row.channel_id).success)
      throw new YoutubeCatalogueDataError("missing_id");
    const title = metadataText(row.title, 500);
    if (!title.trim()) throw new YoutubeCatalogueDataError("invalid_row");
    const upload =
      typeof row.upload_date === "string" && /^\d{8}$/.test(row.upload_date)
        ? sourceDay(
            `${row.upload_date.slice(0, 4)}-${row.upload_date.slice(4, 6)}-${row.upload_date.slice(6)}`
          )
        : undefined;
    return youtubeIndexRowSchema.parse({
      videoId: id.data,
      firstSeenAt: indexedAt,
      channelId: channel.id,
      mappingKey: youtubeMappingKey(mapping),
      availability: "listed",
      content: {
        channel: channel.name,
        topic: mapping.name,
        title,
        description: metadataText(row.description, 8000),
        duration:
          typeof row.duration === "number" && Number.isFinite(row.duration) && row.duration > 0
            ? row.duration
            : 0,
        size: 0,
        filmlisteTimestamp: indexedAt,
        url_website: `https://www.youtube.com/watch?v=${id.data}`,
        url_video: "",
        url_video_hd: "",
        url_video_low: "",
        contentDates: { ...(upload ? { providerDay: upload } : {}), catalogueUpdatedAt: indexedAt },
      },
    });
  });
}

/** Verify actual saved/read-back rows, not a 200 response or echoed success flag. */
export function confirmedYoutubeSave(payload: unknown, submitted: YoutubeSave): YoutubeSnapshot {
  const result = payload as { success?: unknown; snapshot?: YoutubeSnapshot };
  const parsed = youtubeSnapshotSchema.safeParse(result?.snapshot);
  const snapshot = parsed.success ? parsed.data : null;
  if (
    result?.success !== true ||
    !snapshot ||
    !/^[a-f0-9]{64}$/.test(snapshot.revision) ||
    snapshot.revision === submitted.revision ||
    snapshot.enabled !== submitted.enabled ||
    !youtubeRegistrySchema.safeParse(snapshot.registry).success ||
    JSON.stringify(snapshot.registry) !== JSON.stringify(submitted.registry)
  )
    throw new Error("Speichern unbestätigt. Vor erneutem Speichern neu laden.");
  return snapshot;
}
