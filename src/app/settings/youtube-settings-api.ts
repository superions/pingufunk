import { ApiClientError, apiFetch } from "@/lib/api-client";
import {
  changeYoutubeTarget,
  youtubeMappingKey,
  youtubeRegistrySchema,
  type YoutubeMapping,
  type YoutubeRegistry,
} from "@/lib/youtube-catalogue";

export class CatalogueRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function requestYoutubeCatalogue<T = Record<string, unknown>>(
  body?: unknown
): Promise<T> {
  try {
    return await apiFetch<T>(
      "/api/youtube/catalogue",
      body === undefined
        ? { timeoutMs: 10_000 }
        : { method: "POST", headers: { "X-Pingufunk-Catalogue": "1" }, body, timeoutMs: 35_000 }
    );
  } catch (err) {
    if (err instanceof ApiClientError) {
      const payload = err.payload as { error?: unknown } | null;
      throw new CatalogueRequestError(
        err.status,
        typeof payload?.error === "string" ? payload.error : "Katalogantwort unbestätigt."
      );
    }
    throw err;
  }
}

export function ensureChannelInRegistry(
  registry: YoutubeRegistry,
  channelId: string,
  channelName: string
): { registry: YoutubeRegistry; existed: boolean } {
  const existed = registry.channels.some((channel) => channel.id === channelId);
  if (!existed && registry.channels.length >= 64) {
    throw new Error("Das Register ist auf 64 Kanäle begrenzt.");
  }
  return {
    existed,
    registry: existed
      ? registry
      : {
          ...registry,
          channels: [...registry.channels, { id: channelId, name: channelName, enabled: false }],
        },
  };
}

export function applyYoutubeMappingUpdate(
  registry: YoutubeRegistry,
  index: number,
  change: Partial<YoutubeMapping>
): YoutubeRegistry {
  return {
    ...registry,
    programMappings: registry.programMappings.map((mapping, i) =>
      i === index
        ? ({
            ...(change.targetId === undefined
              ? mapping
              : changeYoutubeTarget(mapping, change.targetId)),
            ...change,
          } as YoutubeMapping)
        : mapping
    ),
  };
}

export function upsertYoutubeMappingInRegistry(
  registry: YoutubeRegistry,
  pending: YoutubeMapping
): { ok: true; registry: YoutubeRegistry } | { ok: false; error: string } {
  const key = youtubeMappingKey(pending);
  const programMappings = registry.programMappings.some((m) => youtubeMappingKey(m) === key)
    ? registry.programMappings.map((m) => (youtubeMappingKey(m) === key ? pending : m))
    : [...registry.programMappings, pending];
  if (programMappings.length > 256) {
    return { ok: false, error: "Das Register ist auf 256 Programmzuordnungen begrenzt." };
  }
  const parsed = youtubeRegistrySchema.safeParse({ ...registry, programMappings });
  if (!parsed.success) {
    return {
      ok: false,
      error: "Eine gültige positive TVDB-/TMDB-ID und einen Programmnamen eingeben.",
    };
  }
  return { ok: true, registry: parsed.data };
}

export function resolvePendingYoutubeMapping(
  registry: YoutubeRegistry,
  source: {
    kind: YoutubeMapping["kind"];
    sourceId: string;
    channelId: string;
    name: string;
    identity?: {
      state: string;
      targetId?: number | null;
      candidates: readonly { name: string }[];
    } | null;
  }
): YoutubeMapping {
  const existing = registry.programMappings.find(
    (m) =>
      m.sourceId === source.sourceId && m.kind === source.kind && m.channelId === source.channelId
  );
  return (
    existing ?? {
      kind: source.kind,
      sourceId: source.sourceId,
      channelId: source.channelId,
      name:
        source.identity?.state === "bound"
          ? (source.identity.candidates[0]?.name ?? source.name)
          : source.name,
      targetId: source.identity?.targetId ?? 0,
      enabled: false,
    }
  );
}

export function parseMaxEntriesPerSource(raw: string | undefined): number {
  const parsed = raw ? Number(raw) : 1000;
  return Number.isSafeInteger(parsed) && parsed >= 100 && parsed <= 5000 ? parsed : 1000;
}
