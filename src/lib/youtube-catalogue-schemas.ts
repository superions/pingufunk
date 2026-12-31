import { z } from "zod";

// Prevent Zod v4's browser JIT probe (`new Function`) from triggering strict CSP `script-src: eval` violations.
if (typeof window !== "undefined") {
  z.config({ jitless: true });
}
import { sourceDay } from "./content-dates.ts";

export const YOUTUBE_REGISTRY_KEY = "internal.youtube.registry.v1";
export const YOUTUBE_INDEX_KEY = "internal.youtube.catalogue.v1";
export const YOUTUBE_ENABLED_KEY = "provider.youtube.enabled";
export const YOUTUBE_REGISTRY_BYTES = 1024 * 1024;
export const YOUTUBE_INDEX_BYTES = 8 * 1024 * 1024;
export const YOUTUBE_PAGE_SIZE = 100;
export const YOUTUBE_REFRESH_MS = 6 * 60 * 60 * 1000;

export const youtubeChannelId = z.string().regex(/^UC[A-Za-z0-9_-]{22}$/);
export const youtubeVideoId = z.string().regex(/^[A-Za-z0-9_-]{11}$/);
export const youtubePlaylistId = z.string().regex(/^PL[A-Za-z0-9_-]{10,78}$/);
const label = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(/^[^\x00-\x1f\x7f]+$/);

const youtubeChannelSchema = z
  .object({
    id: youtubeChannelId,
    name: label,
    enabled: z.boolean(),
  })
  .strict();

const youtubeMappingSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("series"),
      sourceNumbering: z.enum(["canonical", "publisher"]).optional(),
      targetOrder: z.literal("aired").optional(),
      episodeTitleAliases: z
        .array(z.object({ source: label, canonical: label }).strict())
        .max(64)
        .optional(),
      channelId: youtubeChannelId,
      sourceId: youtubePlaylistId,
      name: label,
      targetId: z.number().int().positive().max(2147483647),
      enabled: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("movie"),
      channelId: youtubeChannelId,
      sourceId: youtubeVideoId,
      name: label,
      targetId: z.number().int().positive().max(2147483647),
      enabled: z.boolean(),
    })
    .strict(),
]);

export type YoutubeChannel = z.infer<typeof youtubeChannelSchema>;
export type YoutubeMapping = z.infer<typeof youtubeMappingSchema>;

/** A new programme identity does not inherit another programme's publisher exceptions. */
export function changeYoutubeTarget(mapping: YoutubeMapping, targetId: number): YoutubeMapping {
  if (mapping.targetId === targetId) return mapping;
  return mapping.kind === "series"
    ? { ...mapping, targetId, sourceNumbering: "canonical", episodeTitleAliases: [] }
    : { ...mapping, targetId };
}

export function youtubeMappingKey(
  mapping: Pick<YoutubeMapping, "channelId" | "kind" | "sourceId">
): string {
  return `${mapping.channelId}/${mapping.kind}/${mapping.sourceId}`;
}

export const youtubeRegistrySchema = z
  .object({
    version: z.literal(1),
    channels: z.array(youtubeChannelSchema).max(64),
    programMappings: z.array(youtubeMappingSchema).max(256),
  })
  .strict()
  .superRefine((registry, context) => {
    const channels = new Set(registry.channels.map((channel) => channel.id));
    const mappings = new Set(registry.programMappings.map(youtubeMappingKey));
    if (
      channels.size !== registry.channels.length ||
      mappings.size !== registry.programMappings.length
    )
      context.addIssue({ code: "custom", message: "Kanal oder Quelle ist doppelt eingetragen." });
    for (const mapping of registry.programMappings)
      if (!channels.has(mapping.channelId))
        context.addIssue({
          code: "custom",
          message: "Eine Programmzuordnung benötigt ihren registrierten Kanal.",
        });
  });

export type YoutubeRegistry = z.infer<typeof youtubeRegistrySchema>;

/** Authoritative envelope stored in `Config["internal.youtube.registry.v1"]`. */
export const youtubeLocalRegistrySchema = z
  .object({ version: z.literal(1), generation: z.uuid(), registry: youtubeRegistrySchema })
  .strict();

export type YoutubeInput = { kind: "channel" | "series" | "movie"; id: string; url: string };

export const youtubeSaveSchema = z
  .object({
    action: z.literal("save"),
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    enabled: z.boolean(),
    registry: youtubeRegistrySchema,
  })
  .strict();
export type YoutubeSave = z.infer<typeof youtubeSaveSchema>;

export const youtubeScanSchema = z
  .object({
    state: z.enum(["idle", "running", "complete", "failed", "limited", "cancelled", "interrupted"]),
    completedMappings: z.number().int().min(0).max(256),
    batches: z.number().int().min(0).max(12800),
    entries: z.number().int().min(0).max(1280000),
    message: z.string().max(500),
  })
  .strict();
export type YoutubeScanState = z.infer<typeof youtubeScanSchema>;

export const youtubeSnapshotSchema = z
  .object({
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    enabled: z.boolean(),
    registry: youtubeRegistrySchema,
    scan: youtubeScanSchema,
    lastCompleteAt: z.number().int().positive().nullable(),
    nextRefreshAt: z.number().int().positive().nullable(),
    indexCurrent: z.boolean(),
    presetChannelIds: z.array(youtubeChannelId).max(64),
    presetMappingKeys: z.array(z.string().max(160)).max(256),
  })
  .strict();
export type YoutubeSnapshot = z.infer<typeof youtubeSnapshotSchema>;

const youtubeIdentitySchema = z
  .object({
    state: z.enum(["bound", "ambiguous", "metadata_unavailable", "not_found"]),
    origin: z.enum(["local", "preset", "metadata", "none"]),
    targetId: z.number().int().positive().nullable(),
    candidates: z
      .array(
        z
          .object({
            targetId: z.number().int().positive(),
            name: label,
            year: z.number().int().min(1800).max(2200).nullable(),
          })
          .strict()
      )
      .max(20),
  })
  .strict()
  .refine((value) => (value.state === "bound") === (value.targetId !== null));
export type YoutubeIdentity = z.infer<typeof youtubeIdentitySchema>;

export const youtubeInspectionSchema = z
  .object({
    kind: z.enum(["channel", "series", "movie"]),
    sourceId: z.string().max(80),
    channelId: youtubeChannelId,
    channelName: label,
    name: label,
    identity: youtubeIdentitySchema.optional(),
  })
  .strict();

export const youtubeIndexRowSchema = z
  .object({
    videoId: youtubeVideoId.nullable(),
    // Independent of playable metadata so temporary unavailability preserves RSS age.
    firstSeenAt: z.number().int().positive().optional(),
    lastKnown: z
      .object({ title: z.string().min(1).max(500), channelId: youtubeChannelId })
      .strict()
      .optional(),
    channelId: youtubeChannelId.nullable(),
    mappingKey: z.string().max(160),
    availability: z.enum(["listed", "unavailable"]),
    content: z
      .object({
        channel: label,
        topic: label,
        title: z.string().min(1).max(500),
        description: z.string().max(8000),
        duration: z.number().finite().nonnegative(),
        size: z.literal(0),
        filmlisteTimestamp: z.number().int().positive(),
        url_website: z.string().regex(/^https:\/\/www\.youtube\.com\/watch\?v=[A-Za-z0-9_-]{11}$/),
        url_video: z.literal(""),
        url_video_hd: z.literal(""),
        url_video_low: z.literal(""),
        contentDates: z
          .object({
            providerDay: z
              .string()
              .regex(/^\d{4}-\d{2}-\d{2}$/)
              .refine((value) => sourceDay(value) === value)
              .optional(),
            catalogueUpdatedAt: z.number().int().positive(),
          })
          .strict(),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .superRefine((row, context) => {
    if (row.lastKnown && row.availability !== "unavailable")
      context.addIssue({ code: "custom", message: "Historical metadata requires unavailable row" });
    if (
      row.availability === "listed"
        ? !row.content ||
          !row.videoId ||
          !row.channelId ||
          row.content.url_website !== `https://www.youtube.com/watch?v=${row.videoId}` ||
          !row.mappingKey.startsWith(`${row.channelId}/`)
        : row.content !== null || row.channelId !== null
    )
      context.addIssue({ code: "custom", message: "Invalid catalogue row" });
  });
export type YoutubeIndexRow = z.infer<typeof youtubeIndexRowSchema>;

export const youtubePageSchema = z
  .object({
    items: z.array(youtubeIndexRowSchema).max(100),
    count: z.number().int().nonnegative(),
    current: z.boolean(),
  })
  .strict();

export class YoutubeCatalogueDataError extends Error {
  readonly reason:
    "missing_id" | "foreign_uploader" | "invalid_row" | "duplicate_id" | "detail_limit";

  constructor(
    reason: "missing_id" | "foreign_uploader" | "invalid_row" | "duplicate_id" | "detail_limit"
  ) {
    super(
      {
        missing_id: "Stabile Video- oder Kanal-ID fehlt in den Metadaten.",
        foreign_uploader:
          "Playlist oder Video gehört zu einem anderen Uploader als dem registrierten Kanal.",
        invalid_row:
          "Unvollständige oder ungültige Katalogzeile; kein vollständiger Index bestätigt.",
        duplicate_id: "Eine Video-ID erscheint mehrfach in derselben Playlist.",
        detail_limit: "Zehn ergänzende Verfügbarkeitsprüfungen erreicht; Katalog unvollständig.",
      }[reason]
    );
    this.reason = reason;
  }
}
