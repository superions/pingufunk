import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import seedData from "../../../data/youtube-sources.json" with { type: "json" };
import { prisma } from "@/lib/db";
import { isPrismaErrorCode, PingufunkError } from "@/lib/errors";
import { createProcessSingleton } from "@/lib/process-singleton";
import { clearSettingsCache } from "@/lib/settings";
import { assertWritesEnabled } from "@/lib/write-gate";
import {
  YOUTUBE_ENABLED_KEY,
  YOUTUBE_INDEX_KEY,
  YOUTUBE_REGISTRY_KEY,
  YOUTUBE_REGISTRY_BYTES,
  YOUTUBE_INDEX_BYTES,
  YOUTUBE_REFRESH_MS,
  mergeYoutubeRegistry,
  youtubeLocalRegistrySchema,
  youtubeRegistrySchema,
  youtubeMappingKey,
  youtubeSaveSchema,
  youtubeScanSchema,
  youtubeIndexRowSchema,
  type YoutubeRegistry,
  type YoutubeSave,
  type YoutubeSnapshot,
  type YoutubeScanState,
  type YoutubeIndexRow,
} from "@/lib/youtube-catalogue";

const seed = youtubeRegistrySchema.parse(seedData);
export const localRegistrySchema = youtubeLocalRegistrySchema;

/** Wrap an imported or updated YouTube registry in the authoritative local persistence envelope. */
export function serializePersistedYoutubeRegistry(registry: YoutubeRegistry): string {
  return JSON.stringify({
    version: 1,
    generation: randomUUID(),
    registry: mergeYoutubeRegistry(seed, registry),
  });
}
export const YOUTUBE_PAGE_PREFIX = `${YOUTUBE_INDEX_KEY}.page.`;
export const YOUTUBE_PAGE_BYTES = 1024 * 1024;

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const manifestSchema = z
  .object({
    version: z.literal(1),
    revision: digest,
    token: z.uuid(),
    attemptedAt: z.number().int().positive(),
    completeAt: z.number().int().positive().nullable(),
    indexRevision: digest.nullable(),
    pages: z
      .array(z.string().regex(/^internal\.youtube\.catalogue\.v1\.page\.[a-f0-9-]{36}\.\d{1,3}$/))
      .max(800),
    count: z.number().int().min(0).max(80000),
    scan: youtubeScanSchema,
  })
  .strict();

export type CatalogueManifest = z.infer<typeof manifestSchema>;
export type LoadedRegistry = {
  registry: YoutubeRegistry;
  revision: string;
  raw: string | null;
  enabled: boolean;
};

export const idleScanState = (): YoutubeScanState => ({
  state: "idle",
  completedMappings: 0,
  batches: 0,
  entries: 0,
  message: "Noch kein Metadatenscan.",
});

export class YoutubeCatalogueError extends PingufunkError {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message, { code: "YOUTUBE_CATALOGUE_ERROR", httpStatus: status });
    this.status = status;
  }
}

export const conflictError = () =>
  new YoutubeCatalogueError(
    409,
    "Der Stand wurde geändert. Neu laden und Änderungen erneut prüfen."
  );

const invalidError = () =>
  new YoutubeCatalogueError(
    503,
    "Gespeicherter YouTube-Katalog ist ungültig. Andere Quellen bleiben unabhängig."
  );

interface YoutubeCatalogueRuntime {
  controller?: AbortController;
  work?: Promise<void>;
  probe: boolean;
  probeWork?: Promise<unknown>;
  revision?: string;
  token?: string;
  scan: YoutubeScanState;
  timer?: ReturnType<typeof setInterval>;
  stopped: boolean;
}

export const youtubeCatalogueRuntime = createProcessSingleton<YoutubeCatalogueRuntime>(
  "youtube.catalogueRuntime",
  () => ({
    probe: false,
    scan: idleScanState(),
    stopped: false,
  })
);

export async function loadRegistry(): Promise<LoadedRegistry> {
  const rows = await prisma.config.findMany({
    where: { key: { in: [YOUTUBE_REGISTRY_KEY, YOUTUBE_ENABLED_KEY] } },
    select: { key: true, value: true },
  });
  const values = new Map(rows.map((row) => [row.key, row.value]));
  const raw = values.get(YOUTUBE_REGISTRY_KEY) ?? null;
  const enable = values.get(YOUTUBE_ENABLED_KEY) ?? "false";
  try {
    if (
      !["true", "false"].includes(enable) ||
      (raw && Buffer.byteLength(raw) > YOUTUBE_REGISTRY_BYTES)
    )
      throw invalidError();
    const local = raw === null ? null : localRegistrySchema.parse(JSON.parse(raw));
    return {
      raw,
      enabled: enable === "true",
      registry: mergeYoutubeRegistry(seed, local?.registry ?? null),
      revision: createHash("sha256")
        .update(JSON.stringify([seed, raw, enable]))
        .digest("hex"),
    };
  } catch {
    throw invalidError();
  }
}

export async function loadManifest(): Promise<{
  value: CatalogueManifest | null;
  raw: string | null;
}> {
  const row = await prisma.config.findUnique({
    where: { key: YOUTUBE_INDEX_KEY },
    select: { value: true },
  });
  if (!row) return { value: null, raw: null };
  try {
    if (Buffer.byteLength(row.value) > 64 * 1024) throw invalidError();
    const value = manifestSchema.parse(JSON.parse(row.value));
    if (value.pages.length !== Math.ceil(value.count / 100)) throw invalidError();
    return { value, raw: row.value };
  } catch {
    throw invalidError();
  }
}

export async function readIndexPage(key: string): Promise<YoutubeIndexRow[]> {
  const row = await prisma.config.findUnique({ where: { key }, select: { value: true } });
  if (!row || Buffer.byteLength(row.value) > YOUTUBE_PAGE_BYTES) throw invalidError();
  try {
    return z.array(youtubeIndexRowSchema).max(100).parse(JSON.parse(row.value));
  } catch {
    throw invalidError();
  }
}

export async function youtubeCatalogueSnapshot(): Promise<YoutubeSnapshot> {
  const runtime = youtubeCatalogueRuntime;
  const [loaded, manifest] = await Promise.all([loadRegistry(), loadManifest()]);
  // Capture local attempt synchronously so status & completed-index metadata stay aligned.
  const local = {
    revision: runtime.revision,
    token: runtime.token,
    scan: runtime.scan,
    active: !!(runtime.work || runtime.probe),
  };
  let persisted = manifest.value;
  if (
    local.revision === loaded.revision &&
    local.token === persisted?.token &&
    persisted?.scan.state === "running" &&
    local.scan.state !== "running"
  )
    persisted = (await loadManifest()).value;
  const sameAttempt = local.revision === loaded.revision && local.token === persisted?.token;
  const scan =
    sameAttempt && persisted?.scan.state === "running"
      ? local.scan
      : (persisted?.scan ?? idleScanState());
  return {
    revision: loaded.revision,
    enabled: loaded.enabled,
    registry: loaded.registry,
    presetChannelIds: seed.channels.map((channel) => channel.id),
    presetMappingKeys: seed.programMappings.map(youtubeMappingKey),
    scan:
      scan.state === "running" && !(sameAttempt && local.active)
        ? {
            ...scan,
            state: "interrupted",
            message:
              "Voriger Scan unbestätigt unterbrochen; letzter vollständiger Index bleibt erhalten.",
          }
        : scan,
    lastCompleteAt: persisted?.completeAt ?? null,
    nextRefreshAt: persisted ? persisted.attemptedAt + YOUTUBE_REFRESH_MS : null,
    indexCurrent: persisted?.indexRevision === loaded.revision,
  };
}

export async function saveYoutubeCatalogue(input: YoutubeSave): Promise<YoutubeSnapshot> {
  const runtime = youtubeCatalogueRuntime;
  assertWritesEnabled();
  const submitted = youtubeSaveSchema.parse(input);
  if (Buffer.byteLength(JSON.stringify(submitted)) > YOUTUBE_REGISTRY_BYTES)
    throw new YoutubeCatalogueError(413, "Kanalregister überschreitet 1 MiB.");
  const loaded = await loadRegistry();
  if (loaded.revision !== submitted.revision) throw conflictError();
  // Seed identities stay visible; users disable them instead of silently deleting a preset.
  const merged = mergeYoutubeRegistry(seed, submitted.registry);
  if (JSON.stringify(merged) !== JSON.stringify(submitted.registry))
    throw new YoutubeCatalogueError(
      400,
      "Vorgaben im Register erhalten und bei Bedarf deaktivieren."
    );
  const raw = JSON.stringify({
    version: 1,
    generation: randomUUID(),
    registry: submitted.registry,
  });
  await prisma.$prepareMutation();
  try {
    await prisma.$transaction(async (tx) => {
      if (loaded.raw === null)
        await tx.config.create({ data: { key: YOUTUBE_REGISTRY_KEY, value: raw } });
      else if (
        (
          await tx.config.updateMany({
            where: { key: YOUTUBE_REGISTRY_KEY, value: loaded.raw },
            data: { value: raw },
          })
        ).count !== 1
      )
        throw conflictError();
      await tx.config.upsert({
        where: { key: YOUTUBE_ENABLED_KEY },
        create: { key: YOUTUBE_ENABLED_KEY, value: String(submitted.enabled) },
        update: { value: String(submitted.enabled) },
      });
    });
  } catch (error) {
    if (error instanceof YoutubeCatalogueError || isPrismaErrorCode(error, "P2002"))
      throw conflictError();
    runtime.controller?.abort();
    clearSettingsCache();
    throw new YoutubeCatalogueError(
      500,
      "Speichern unbestätigt. Gespeicherten Stand vor erneutem Speichern neu laden."
    );
  }
  runtime.controller?.abort();
  clearSettingsCache();
  const { clearEnrichmentMemoryState } = await import("@/sources/enrichment-store");
  clearEnrichmentMemoryState();
  // Independent database readback; a lost acknowledgement is never retried automatically.
  const confirmed = await youtubeCatalogueSnapshot();
  if (
    confirmed.enabled !== submitted.enabled ||
    JSON.stringify(confirmed.registry) !== JSON.stringify(submitted.registry)
  )
    throw conflictError();
  return confirmed;
}

export async function youtubeCataloguePage(page: number) {
  if (!Number.isSafeInteger(page) || page < 0 || page >= 800)
    throw new YoutubeCatalogueError(400, "Ungültige Inventarseite.");
  const loaded = await loadRegistry();
  let { value } = await loadManifest();
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!value || page >= value.pages.length)
      return { items: [], count: value?.count ?? 0, current: false };
    const selected = value.pages[page];
    try {
      const items = await readIndexPage(selected);
      if (items.length !== Math.min(100, value.count - page * 100)) throw invalidError();
      return { items, count: value.count, current: value.indexRevision === loaded.revision };
    } catch (error) {
      if (attempt !== 0) throw error;
      const fresh = await loadManifest();
      // Only a committed replacement justifies retrying; corruption stays an error.
      if (!fresh.value || fresh.value.pages[page] === selected) throw error;
      value = fresh.value;
    }
  }
  throw invalidError();
}

/** Bounded read-only setup snapshot, never an implicit metadata scan or media proof. */
export async function readYoutubeCatalogueIndex() {
  const loaded = await loadRegistry();
  let { value, raw: manifestRaw } = await loadManifest();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const rows: YoutubeIndexRow[] = [];
      if (value?.pages.length) {
        const pages = await prisma.config.findMany({
          where: { key: { in: value.pages } },
          select: { key: true, value: true },
        });
        const byKey = new Map(pages.map((page) => [page.key, page.value]));
        let bytes = 0;
        if (byKey.size !== value.pages.length) throw invalidError();
        for (const [number, key] of value.pages.entries()) {
          const raw = byKey.get(key)!;
          bytes += Buffer.byteLength(raw);
          if (Buffer.byteLength(raw) > YOUTUBE_PAGE_BYTES || bytes > YOUTUBE_INDEX_BYTES)
            throw invalidError();
          const page = z.array(youtubeIndexRowSchema).max(100).parse(JSON.parse(raw));
          if (page.length !== Math.min(100, value.count - number * 100)) throw invalidError();
          rows.push(...page);
        }
        if (rows.length !== value.count) throw invalidError();
      } else if (value?.count) throw invalidError();
      return {
        revision: loaded.revision,
        registry: loaded.registry,
        enabled: loaded.enabled,
        guardValues:
          loaded.raw && manifestRaw
            ? [
                { key: YOUTUBE_REGISTRY_KEY, value: loaded.raw },
                { key: YOUTUBE_ENABLED_KEY, value: String(loaded.enabled) },
                { key: YOUTUBE_INDEX_KEY, value: manifestRaw },
              ]
            : [],
        rows,
        indexed: value?.completeAt !== null && value?.completeAt !== undefined,
        current: value?.indexRevision === loaded.revision,
        at: value?.completeAt ?? null,
      };
    } catch (error) {
      if (attempt !== 0) throw error;
      const latest = await loadManifest();
      const fresh = latest.value;
      if (!fresh || JSON.stringify(fresh.pages) === JSON.stringify(value?.pages)) throw error;
      value = fresh;
      manifestRaw = latest.raw;
    }
  }
  throw invalidError();
}

export async function assertYoutubeCatalogueRevision(revision: string) {
  if ((await loadRegistry()).revision !== revision) throw conflictError();
}
