import { randomUUID } from "node:crypto";
import { recordActivity } from "@/lib/activity-log";
import { prisma } from "@/lib/db";
import { notifyWorkerAlert } from "@/lib/notifications";
import { getNumberSetting } from "@/lib/settings";
import { assertWritesEnabled, writesEnabled } from "@/lib/write-gate";
import {
  readYoutubeCataloguePage,
  readYoutubeMetadata,
  YoutubeMetadataError,
  type YoutubeCatalogueChecks,
} from "@/sources/registry";
import {
  YOUTUBE_INDEX_BYTES,
  YOUTUBE_INDEX_KEY,
  YOUTUBE_REFRESH_MS,
  YOUTUBE_REGISTRY_KEY,
  normalizeYoutubeInspection,
  normalizeYoutubePage,
  YoutubeCatalogueDataError,
  youtubeInput,
  type YoutubeIndexRow,
  type YoutubeInput,
  type YoutubeScanState,
} from "@/lib/youtube-catalogue";
import {
  conflictError,
  idleScanState,
  loadManifest,
  loadRegistry,
  localRegistrySchema,
  readIndexPage,
  YOUTUBE_PAGE_BYTES,
  YOUTUBE_PAGE_PREFIX,
  YoutubeCatalogueError,
  youtubeCatalogueRuntime,
  type CatalogueManifest,
  type LoadedRegistry,
} from "./registry-store";

export async function inspectYoutubeSource(value: string) {
  const runtime = youtubeCatalogueRuntime;
  let input: YoutubeInput;
  try {
    input = youtubeInput(value);
  } catch {
    throw new YoutubeCatalogueError(
      400,
      "Eine gültige YouTube-Kanal-, Playlist- oder Video-Adresse eingeben."
    );
  }
  if (runtime.work || runtime.probe || runtime.stopped)
    throw new YoutubeCatalogueError(409, "Ein Metadatenabruf läuft bereits.");
  runtime.probe = true;
  const controller = new AbortController();
  runtime.controller = controller;
  const deadlineAt = Date.now() + 30000;
  const inspecting = (async () => {
    const source = normalizeYoutubeInspection(
      await readYoutubeMetadata(input, 0, controller.signal),
      input
    );
    controller.signal.throwIfAborted();
    if (source.kind === "channel") return source;
    const loaded = await loadRegistry();
    controller.signal.throwIfAborted();
    const local = loaded.raw ? localRegistrySchema.parse(JSON.parse(loaded.raw)).registry : null;
    const { suggestYoutubeIdentity } = await import("@/orchestration/youtube/identities");
    const identity = await suggestYoutubeIdentity(
      { ...source, kind: source.kind },
      local,
      deadlineAt
    );
    controller.signal.throwIfAborted();
    return { ...source, identity };
  })();
  // Shutdown drains the complete inspection, including its bounded metadata lookup.
  runtime.probeWork = inspecting;
  try {
    return await inspecting;
  } finally {
    runtime.probe = false;
    runtime.probeWork = undefined;
    if (runtime.controller === controller) runtime.controller = undefined;
  }
}

async function scanCatalogue(
  loaded: LoadedRegistry,
  reservation: CatalogueManifest,
  reservedRaw: string,
  controller: AbortController
): Promise<void> {
  const runtime = youtubeCatalogueRuntime;
  const rows: YoutubeIndexRow[] = [];
  let bytes = 64 * 1024;
  const firstSeen = new Map<string, number>();
  const lastKnown = new Map<string, NonNullable<YoutubeIndexRow["lastKnown"]>>();
  const availabilityChecks: YoutubeCatalogueChecks = { count: 0, known: new Map() };

  try {
    for (const key of reservation.pages) {
      const page = await readIndexPage(key);
      for (const row of page) {
        const observed = row.firstSeenAt ?? row.content?.filmlisteTimestamp;
        if (row.videoId && observed)
          firstSeen.set(row.videoId, Math.min(firstSeen.get(row.videoId) ?? Infinity, observed));
        if (row.videoId) {
          const known =
            row.content && row.channelId
              ? { title: row.content.title, channelId: row.channelId }
              : row.lastKnown;
          if (known) lastKnown.set(`${row.mappingKey}/${row.videoId}`, known);
        }
      }
    }
    const mappings = loaded.registry.programMappings.filter(
      (mapping) =>
        mapping.enabled &&
        loaded.registry.channels.some(
          (channel) => channel.id === mapping.channelId && channel.enabled
        )
    );
    const maxEntries = await getNumberSetting("youtube.maxEntriesPerSource");
    const maxBatches = Math.ceil(maxEntries / 100);
    for (const mapping of mappings) {
      const seen = new Set<string>();
      for (let batch = 0; batch < maxBatches; batch++) {
        controller.signal.throwIfAborted();
        if (!writesEnabled() || (await loadRegistry()).revision !== loaded.revision)
          throw conflictError();
        const input: YoutubeInput = youtubeInput(mapping.sourceId);
        const page = normalizeYoutubePage(
          await readYoutubeCataloguePage(
            input,
            batch * 100,
            controller.signal,
            availabilityChecks,
            maxEntries
          ),
          mapping,
          loaded.registry.channels.find((channel) => channel.id === mapping.channelId)!,
          Math.floor(Date.now() / 1000)
        );
        const remainingForSource = Math.max(0, maxEntries - batch * 100);
        const boundedPage = mapping.kind === "movie" ? page : page.slice(0, remainingForSource);
        for (const row of boundedPage) {
          if (row.videoId && row.firstSeenAt) {
            row.firstSeenAt = firstSeen.get(row.videoId) ?? row.firstSeenAt;
            if (row.content) row.content.filmlisteTimestamp = row.firstSeenAt;
            firstSeen.set(row.videoId, row.firstSeenAt);
          }
          if (row.videoId && row.availability === "unavailable") {
            const known = lastKnown.get(`${row.mappingKey}/${row.videoId}`);
            if (known) row.lastKnown = known;
          }
          if (row.videoId && seen.has(row.videoId))
            throw new YoutubeCatalogueDataError("duplicate_id");
          if (row.videoId) seen.add(row.videoId);
          bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
          if (bytes > YOUTUBE_INDEX_BYTES)
            throw new YoutubeCatalogueError(413, "Metadatenindex überschreitet 8 MiB.");
          rows.push(row);
        }
        runtime.scan = { ...runtime.scan, batches: runtime.scan.batches + 1, entries: rows.length };
        if (mapping.kind === "movie" || boundedPage.length < 100) break;
        if (batch === maxBatches - 1)
          throw new YoutubeCatalogueError(
            413,
            `Playlistfenster von ${maxEntries.toLocaleString("de-DE")} Videos erreicht; Abdeckung unvollständig.`
          );
      }
      runtime.scan = { ...runtime.scan, completedMappings: runtime.scan.completedMappings + 1 };
    }
    controller.signal.throwIfAborted();
    const finished: YoutubeScanState = {
      ...runtime.scan,
      state: "complete",
      message: "Metadatenscan vollständig. Inhalte und Zuordnungen sind noch keine Medienfreigabe.",
    };
    const pageValues = Array.from({ length: Math.ceil(rows.length / 100) }, (_, i) =>
      JSON.stringify(rows.slice(i * 100, i * 100 + 100))
    );
    if (pageValues.some((value) => Buffer.byteLength(value) > YOUTUBE_PAGE_BYTES))
      throw new YoutubeCatalogueError(413, "Inventarseite überschreitet 1 MiB.");
    const pages = pageValues.map((_, i) => `${YOUTUBE_PAGE_PREFIX}${reservation.token}.${i}`);
    const completed: CatalogueManifest = {
      ...reservation,
      pages,
      count: rows.length,
      completeAt: Date.now(),
      indexRevision: loaded.revision,
      scan: finished,
    };
    await prisma.$prepareMutation();
    await prisma.$transaction(
      async (tx) => {
        controller.signal.throwIfAborted();
        if (
          (
            await tx.config.updateMany({
              where: { key: YOUTUBE_REGISTRY_KEY, value: loaded.raw! },
              data: { value: loaded.raw! },
            })
          ).count !== 1
        )
          throw conflictError();
        if (
          (
            await tx.config.updateMany({
              where: { key: YOUTUBE_INDEX_KEY, value: reservedRaw },
              data: { value: JSON.stringify(completed) },
            })
          ).count !== 1
        )
          throw conflictError();
        await tx.config.deleteMany({ where: { key: { startsWith: YOUTUBE_PAGE_PREFIX } } });
        for (let i = 0; i < pages.length; i++)
          await tx.config.create({ data: { key: pages[i], value: pageValues[i] } });
        controller.signal.throwIfAborted();
      },
      { timeout: 15000 }
    );
    runtime.scan = finished;
  } catch (error) {
    runtime.scan = {
      ...runtime.scan,
      state: controller.signal.aborted
        ? "cancelled"
        : (error instanceof YoutubeCatalogueError && error.status === 413) ||
            (error instanceof YoutubeCatalogueDataError && error.reason === "detail_limit")
          ? "limited"
          : "failed",
      message: controller.signal.aborted
        ? "Scan beendet; kein neuer Index veröffentlicht."
        : error instanceof YoutubeCatalogueError ||
            error instanceof YoutubeMetadataError ||
            error instanceof YoutubeCatalogueDataError
          ? error.message
          : "Metadatenscan fehlgeschlagen; letzter vollständiger Index bleibt erhalten.",
    };
    if (!controller.signal.aborted) {
      recordActivity({
        category: "error",
        type: "youtube.refresh_failed",
        target: "YouTube-Register",
        outcome: "error",
        detail: runtime.scan.message,
      });
      void notifyWorkerAlert({
        kind: "youtube_refresh_failed",
        source: "youtube",
        error: runtime.scan.message,
      });
    }
    try {
      if (writesEnabled() && (await loadRegistry()).revision === loaded.revision)
        await prisma.config.updateMany({
          where: { key: YOUTUBE_INDEX_KEY, value: reservedRaw },
          data: { value: JSON.stringify({ ...reservation, scan: runtime.scan }) },
        });
    } catch {
      /* Uncertain status persistence never retries or publishes partial pages. */
    }
  }
}

export async function refreshYoutubeCatalogue(revision: string): Promise<void> {
  const runtime = youtubeCatalogueRuntime;
  assertWritesEnabled();
  if (runtime.work || runtime.probe || runtime.stopped)
    throw new YoutubeCatalogueError(409, "Ein Metadatenabruf läuft bereits oder wird beendet.");
  const loaded = await loadRegistry();
  if (loaded.revision !== revision) throw conflictError();
  if (
    !loaded.enabled ||
    !loaded.registry.programMappings.some(
      (mapping) =>
        mapping.enabled &&
        loaded.registry.channels.some(
          (channel) => channel.id === mapping.channelId && channel.enabled
        )
    )
  )
    throw new YoutubeCatalogueError(
      409,
      "Zuerst einen Kanal und eine Programmzuordnung aktivieren und speichern."
    );
  const old = await loadManifest();
  if (old.value && Date.now() - old.value.attemptedAt < YOUTUBE_REFRESH_MS)
    throw new YoutubeCatalogueError(
      409,
      "Nächster Scan frühestens sechs Stunden nach dem letzten Versuch."
    );
  if (runtime.work || runtime.probe || runtime.stopped)
    throw new YoutubeCatalogueError(409, "Ein Metadatenabruf läuft bereits oder wird beendet.");
  runtime.probe = true;
  const controller = new AbortController();
  runtime.controller = controller;
  runtime.revision = revision;
  runtime.scan = {
    ...idleScanState(),
    state: "running",
    message: "Metadaten werden seriell geprüft.",
  };
  const reservation: CatalogueManifest = {
    version: 1,
    revision,
    token: randomUUID(),
    attemptedAt: Date.now(),
    completeAt: old.value?.completeAt ?? null,
    indexRevision: old.value?.indexRevision ?? null,
    pages: old.value?.pages ?? [],
    count: old.value?.count ?? 0,
    scan: runtime.scan,
  };
  const raw = JSON.stringify(reservation);
  runtime.token = reservation.token;
  const claim = (async () => {
    try {
      await prisma.$prepareMutation();
      controller.signal.throwIfAborted();
      await prisma.$transaction(async (tx) => {
        controller.signal.throwIfAborted();
        if (
          (
            await tx.config.updateMany({
              where: { key: YOUTUBE_REGISTRY_KEY, value: loaded.raw! },
              data: { value: loaded.raw! },
            })
          ).count !== 1
        )
          throw conflictError();
        if (old.raw === null)
          await tx.config.create({ data: { key: YOUTUBE_INDEX_KEY, value: raw } });
        else if (
          (
            await tx.config.updateMany({
              where: { key: YOUTUBE_INDEX_KEY, value: old.raw },
              data: { value: raw },
            })
          ).count !== 1
        )
          throw conflictError();
        controller.signal.throwIfAborted();
      });
      runtime.work = scanCatalogue(loaded, reservation, raw, controller).finally(() => {
        runtime.work = undefined;
        if (runtime.controller === controller) runtime.controller = undefined;
      });
    } finally {
      runtime.probe = false;
      if (!runtime.work && runtime.controller === controller) runtime.controller = undefined;
    }
  })();
  runtime.probeWork = claim;
  try {
    await claim;
  } finally {
    if (runtime.probeWork === claim) runtime.probeWork = undefined;
  }
}

export async function cancelYoutubeCatalogue(): Promise<void> {
  const runtime = youtubeCatalogueRuntime;
  runtime.controller?.abort();
  await Promise.allSettled([runtime.work, runtime.probeWork]);
  await runtime.work;
}

/** Six-hour serial refresh; startup and health reads never trigger a scan. */
export function startYoutubeCatalogueRefresh(): void {
  const runtime = youtubeCatalogueRuntime;
  if (runtime.timer) return;
  runtime.stopped = false;
  runtime.timer = setInterval(() => {
    if (!writesEnabled() || runtime.work || runtime.probe || runtime.stopped) return;
    void loadRegistry()
      .then(async (loaded) => {
        if (!loaded.enabled) return;
        const { value } = await loadManifest();
        if (!value || Date.now() - value.attemptedAt >= YOUTUBE_REFRESH_MS)
          await refreshYoutubeCatalogue(loaded.revision);
      })
      .catch(() => {});
  }, YOUTUBE_REFRESH_MS);
  runtime.timer.unref();
}

export async function stopYoutubeCatalogueRefresh(): Promise<void> {
  const runtime = youtubeCatalogueRuntime;
  runtime.stopped = true;
  clearInterval(runtime.timer);
  runtime.timer = undefined;
  await cancelYoutubeCatalogue();
}
