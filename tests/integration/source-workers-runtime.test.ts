import { expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { youtubeWatchUrl, type YoutubeSourceReference } from "../../src/lib/youtube-source";
import { createJobSpec } from "../../src/lib/job-spec";
import { syntheticYoutubeExpectations, syntheticYoutubeSource } from "../fixtures/youtube";
import { resolveTestFfmpegTools } from "../fixtures/ffmpeg-tooling";
import { selectedTestBackends } from "./backend-selection";

// Real database, queue and file owners; source network adapters are synthetic.
const backends = selectedTestBackends();
const pgUrl = process.env.PINGUFUNK_TEST_DATABASE_URL;
if (backends.includes("postgresql")) {
  if (process.env.PINGUFUNK_REQUIRE_PG_TESTS !== "1") {
    throw Error("PostgreSQL integration project requires PINGUFUNK_REQUIRE_PG_TESTS=1");
  }
  const url = new URL(pgUrl ?? "");
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    url.pathname !== "/pingufunk_qa"
  )
    throw Error("Disposable loopback PostgreSQL required");
}

for (const provider of backends)
  for (const [stop, mp4Limit] of [
    ["abort", 4],
    ["drain", 2],
  ] as const)
    it(`${stop}s three source workers with ${mp4Limit} MP4 slots under one real ${provider} fence`, async () => {
      const root = await mkdtemp(path.join(tmpdir(), "pingufunk-source-workers-"));
      const pg = provider === "postgresql" ? new URL(pgUrl!) : null;
      pg?.searchParams.set("schema", "p17_source_workers");
      vi.stubEnv("DATABASE_URL", pg?.href ?? `file:${path.join(root, "jobs.sqlite")}`);
      vi.stubEnv("DATABASE_URL_FILE", undefined);
      vi.stubEnv("DATABASE_PROVIDER", provider);
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
      vi.stubEnv("DOWNLOAD_TEMP_PATH", path.join(root, "incomplete"));
      vi.resetModules();
      delete (globalThis as { prisma?: unknown }).prisma;
      expect(
        spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
          env: process.env,
          encoding: "utf8",
          timeout: 30000,
        }).status
      ).toBe(0);
      const { prisma } = await import("../../src/lib/db");
      const manager = await import("../../src/server/download-manager");
      const { acquireWorkerLease, WORKER_LEASE_KEY } =
        await import("../../src/server/worker-lease");
      const { getDownloadWorkerState } = await import("../../src/server/download-worker-state");
      const { youtubeDownloadAdapter } = await import("../../src/transports/youtube");
      const { mp4DownloadAdapter } = await import("../../src/transports/mp4");
      const { hlsDownloadAdapter } = await import("../../src/transports/hls");
      const source: YoutubeSourceReference = {
        version: 1,
        family: "youtube",
        videoId: "abcdefghijk",
        channelId: "UC" + "a".repeat(22),
        mappingRevision: "a".repeat(64),
        originalTitle: "Synthetic",
        programme: { kind: "movie", targetId: 42 },
        selection: {
          videoFormat: "137",
          audioFormat: "140",
          audioTrack: "140",
          language: "de",
          width: 1920,
          height: 1080,
          duration: 120,
        },
      };
      const expectations = createJobSpec({
        url: youtubeWatchUrl(source),
        transport: "youtube",
        audioLanguage: "de",
        youtubeRef: source,
      });
      const begun = new Set<string>();
      const mp4Started = new Set<string>();
      const mp4Admissions: string[] = [];
      const aborted = new Set<string>();
      let finishMedia!: () => void;
      let finishYoutube!: () => void;
      let finishSecondMedia!: () => void;
      let finishHls!: () => void;
      const mediaGate = new Promise<void>((resolve) => {
        finishMedia = resolve;
      });
      const youtube = vi
        .spyOn(youtubeDownloadAdapter, "transfer")
        .mockImplementation(async (_source, context) => {
          begun.add("youtube");
          await new Promise<void>((resolve, reject) => {
            finishYoutube = resolve;
            context.signal.addEventListener(
              "abort",
              () => {
                aborted.add("youtube");
                reject(new Error("Owned shutdown"));
              },
              { once: true }
            );
          });
          const file = path.join(context.stagingDirectory, context.filename + ".webm");
          await writeFile(file, "finished youtube bytes");
          return { path: file, extension: ".webm" };
        });
      const mp4 = vi
        .spyOn(mp4DownloadAdapter, "transfer")
        .mockImplementation(async (_source, context) => {
          mp4Started.add(context.filename);
          mp4Admissions.push(context.filename);
          begun.add("mp4");
          if (context.filename === "Synthetic.Second.Mediathek") {
            begun.add("second-media");
            await new Promise<void>((resolve, reject) => {
              finishSecondMedia = resolve;
              context.signal.addEventListener(
                "abort",
                () => {
                  aborted.add("mp4");
                  reject(new Error("Owned shutdown"));
                },
                { once: true }
              );
            });
          }
          await mediaGate;
          const file = path.join(context.stagingDirectory, context.filename + ".webm");
          await writeFile(file, "synthetic media");
          return { path: file, extension: ".webm" };
        });
      let running: Promise<void> | undefined;
      const hls = vi
        .spyOn(hlsDownloadAdapter, "transfer")
        .mockImplementation(async (_source, context) => {
          begun.add("hls");
          await new Promise<void>((resolve, reject) => {
            finishHls = resolve;
            context.signal.addEventListener(
              "abort",
              () => {
                aborted.add("hls");
                reject(new Error("Owned shutdown"));
              },
              { once: true }
            );
          });
          const file = path.join(context.stagingDirectory, context.filename + ".mkv");
          await writeFile(file, "synthetic HLS bytes");
          return { path: file, extension: ".mkv" };
        });
      try {
        await prisma.config.createMany({
          data: [
            { key: "download.path", value: root },
            { key: "download.convertToMkv", value: "false" },
            ...(mp4Limit === 4 ? [] : [{ key: "download.parallel.mp4", value: String(mp4Limit) }]),
          ],
        });
        await prisma.download.createMany({
          data: [
            {
              id: "youtube",
              title: "Synthetic.YouTube",
              url: youtubeWatchUrl(source),
              category: "radarr",
              mediaExpectations: JSON.stringify(expectations),
              createdAt: new Date(0),
            },
            {
              id: "media",
              title: "Synthetic.Mediathek",
              url: "https://synthetic.invalid/media.mp4",
              category: "sonarr",
              createdAt: new Date(1),
            },
            {
              id: "next-youtube",
              title: "Synthetic.Next",
              url: youtubeWatchUrl(source),
              category: "radarr",
              mediaExpectations: JSON.stringify(expectations),
              createdAt: new Date(2),
            },
            {
              id: "hls",
              title: "Synthetic.HLS",
              url: "https://synthetic.invalid/master.m3u8",
              category: "sonarr",
              createdAt: new Date(3),
            },
            ...Array.from({ length: 4 }, (_, i) => ({
              id: `parallel-media-${i}`,
              title: `Parallel.MP4.${i}`,
              url: `https://synthetic.invalid/media-${i}.mp4`,
              category: "sonarr",
              createdAt: new Date(10 + i),
            })),
          ],
        });
        const queued = await prisma.download.findUniqueOrThrow({ where: { id: "next-youtube" } });
        const sentinel = path.join(root, "existing.partial");
        await writeFile(sentinel, "preserved bytes");
        running = manager.startDownloadProcessing();
        await vi.waitFor(() => expect(begun).toEqual(new Set(["youtube", "mp4", "hls"])));
        await vi.waitFor(() => expect(mp4Started.size).toBe(mp4Limit));
        expect(manager.getWorkerRuntimeState().workerLimits).toEqual({
          mp4: mp4Limit,
          hls: 1,
          youtube: 1,
        });
        expect(
          (await prisma.download.findUniqueOrThrow({ where: { id: "parallel-media-3" } })).status
        ).toBe("queued");
        expect(await acquireWorkerLease()).toBeNull();
        expect(await prisma.download.findUnique({ where: { id: "next-youtube" } })).toEqual(queued);
        finishMedia();
        await vi.waitFor(async () =>
          expect((await prisma.download.findUnique({ where: { id: "media" } }))?.status).toBe(
            "completed"
          )
        );
        const imported = await prisma.download.findUniqueOrThrow({ where: { id: "media" } });
        expect(imported.filePath).toContain(path.join(root, "sonarr"));
        expect(await readFile(imported.filePath!, "utf8")).toBe("synthetic media");
        expect(mp4Admissions.length).toBe(new Set(mp4Admissions).size);
        expect((await prisma.download.findUnique({ where: { id: "youtube" } }))?.status).toBe(
          "downloading"
        );
        await prisma.download.create({
          data: {
            id: "second-media",
            title: "Synthetic.Second.Mediathek",
            category: "sonarr",
            url: "https://synthetic.invalid/second.mp4",
          },
        });
        void manager.startDownloadProcessing();
        await vi.waitFor(() => expect(begun.has("second-media")).toBe(true), { timeout: 3000 });
        if (stop === "drain") {
          let drained = false;
          const draining = manager.drainDownloadProcessing().then(() => {
            drained = true;
          });
          await manager.startDownloadProcessing();
          expect(drained).toBe(false);
          expect(aborted.size).toBe(0);
          expect(await acquireWorkerLease()).toBeNull();
          finishYoutube();
          await vi.waitFor(async () =>
            expect(
              (await prisma.download.findUniqueOrThrow({ where: { id: "youtube" } })).status
            ).toBe("completed")
          );
          expect(drained).toBe(false);
          expect(await prisma.download.findUnique({ where: { id: "next-youtube" } })).toEqual(
            queued
          );
          finishSecondMedia();
          await vi.waitFor(async () =>
            expect(
              (await prisma.download.findUniqueOrThrow({ where: { id: "second-media" } })).status
            ).toBe("completed")
          );
          expect(drained).toBe(false);
          expect(await acquireWorkerLease()).toBeNull();
          finishHls();
          await draining;
          expect(aborted.size).toBe(0);
          expect(manager.getWorkerRuntimeState()).toMatchObject({
            drainRequested: true,
            state: "paused",
            exclusiveOwnership: "idle",
          });
          for (const id of ["youtube", "second-media", "hls"]) {
            const row = await prisma.download.findUniqueOrThrow({ where: { id } });
            expect(row.status).toBe("completed");
            expect((await readFile(row.filePath!, "utf8")).length).toBeGreaterThan(0);
          }
        } else await manager.shutdownDownloadProcessing();
        await running;
        expect(aborted).toEqual(stop === "abort" ? new Set(["youtube", "mp4", "hls"]) : new Set());
        expect((await prisma.download.findUnique({ where: { id: "youtube" } }))?.status).toBe(
          stop === "abort" ? "failed" : "completed"
        );
        expect(await prisma.download.findUnique({ where: { id: "next-youtube" } })).toEqual(queued);
        expect(await readFile(sentinel, "utf8")).toBe("preserved bytes");
        expect(await readFile(imported.filePath!, "utf8")).toBe("synthetic media");
        expect(
          JSON.parse(
            (await prisma.config.findUniqueOrThrow({ where: { key: WORKER_LEASE_KEY } })).value
          ).owner
        ).toBe("");
      } finally {
        finishMedia();
        finishYoutube?.();
        finishSecondMedia?.();
        finishHls?.();
        await manager.shutdownDownloadProcessing();
        await running;
        getDownloadWorkerState().shuttingDown = false;
        getDownloadWorkerState().drainRequested = false;
        youtube.mockRestore();
        mp4.mockRestore();
        hls.mockRestore();
        if (pg) {
          await prisma.download.deleteMany();
          await prisma.config.deleteMany();
        }
        await prisma.$disconnect();
        delete (globalThis as { prisma?: unknown }).prisma;
        vi.unstubAllEnvs();
        vi.resetModules();
        await rm(root, { recursive: true, force: true });
      }
    }, 30000);

for (const provider of backends) {
  it(`enforces pre-download diskspace guard and sidecar/fault-tolerant subtitles on ${provider}`, async () => {
    const http = await import("node:http");
    const root = await mkdtemp(path.join(tmpdir(), "pingufunk-phase2-workers-"));
    const pg = provider === "postgresql" ? new URL(pgUrl!) : null;
    pg?.searchParams.set("schema", "p17_source_workers");
    vi.stubEnv("DATABASE_URL", pg?.href ?? `file:${path.join(root, "jobs.sqlite")}`);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    vi.stubEnv("DOWNLOAD_TEMP_PATH", path.join(root, "incomplete"));
    vi.resetModules();
    delete (globalThis as { prisma?: unknown }).prisma;
    expect(
      spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
        env: process.env,
        encoding: "utf8",
        timeout: 30000,
      }).status
    ).toBe(0);

    let mediaRequests = 0;
    const server = http.createServer((req, res) => {
      if (
        req.url === "/video-ok.mp4" ||
        req.url === "/video-sub404.mp4" ||
        req.url === "/video-lowdisk.mp4"
      ) {
        mediaRequests++;
        const bytes = Buffer.from("synthetic-mp4-content-bytes");
        res.writeHead(200, { "Content-Length": String(bytes.length), ETag: '"mp4-1"' });
        res.end(bytes);
        return;
      }
      if (req.url === "/sub-hoh.xml") {
        const ttml = `<?xml version="1.0" encoding="UTF-8"?><tt xmlns="http://www.w3.org/ns/ttml"><body><div><p begin="00:00:01.000" end="00:00:03.500"><span>Hallo Welt</span></p></div></body></tt>`;
        res.writeHead(200, { "Content-Type": "application/ttml+xml" });
        res.end(ttml);
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const { prisma } = await import("../../src/lib/db");
    const manager = await import("../../src/server/download-manager");
    const { setStatfsImplementationForTests } = await import("../../src/server/disk-space");
    const { saveStoredEnrichment } = await import("../../src/sources/enrichment-store");
    const { getDownloadWorkerState } = await import("../../src/server/download-worker-state");

    try {
      await prisma.config.createMany({
        data: [
          { key: "download.path", value: root },
          { key: "download.convertToMkv", value: "false" },
          { key: "download.includeSubtitles", value: "true" },
        ],
      });

      // 1. Pre-download diskspace guard: fail closed BEFORE any HTTP request when disk is too full
      setStatfsImplementationForTests(async () => ({ bavail: 10, bsize: 4096 }));
      await prisma.download.create({
        data: {
          id: "low-disk-job",
          title: "Low.Disk.Episode",
          category: "sonarr",
          url: `${baseUrl}/video-lowdisk.mp4`,
          totalSize: BigInt(100 * 1024 * 1024),
        },
      });
      await manager.startDownloadProcessing();
      const lowDiskRow = await prisma.download.findUniqueOrThrow({ where: { id: "low-disk-job" } });
      expect(lowDiskRow.status).toBe("failed");
      expect(lowDiskRow.error).toContain("Insufficient disk space");
      expect(mediaRequests).toBe(0);

      // 2. Restore ample free space: verify TTML->SRT sidecar creation + 404 subtitle fault tolerance
      setStatfsImplementationForTests(async () => ({ bavail: 10_000_000, bsize: 4096 }));
      const videoWithSub = `${baseUrl}/video-ok.mp4`;
      const videoWithBrokenSub = `${baseUrl}/video-sub404.mp4`;

      await saveStoredEnrichment(videoWithSub, {
        sourceModule: "zdf",
        audioLanguage: "de",
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        subtitleTracks: [
          {
            url: `${baseUrl}/sub-hoh.xml`,
            language: "deu",
            format: "ttml",
            hearingImpaired: true,
          },
        ],
        status: "ok",
      });
      await saveStoredEnrichment(videoWithBrokenSub, {
        sourceModule: "zdf",
        audioLanguage: "de",
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        subtitleTracks: [
          {
            url: `${baseUrl}/missing-sub.vtt`,
            language: "deu",
            format: "vtt",
          },
        ],
        status: "ok",
      });

      await prisma.download.createMany({
        data: [
          {
            id: "sub-ok-job",
            title: "Subtitled.Show.S01E01",
            category: "sonarr",
            url: videoWithSub,
            createdAt: new Date(100),
          },
          {
            id: "sub-404-job",
            title: "BrokenSub.Show.S01E02",
            category: "sonarr",
            url: videoWithBrokenSub,
            createdAt: new Date(200),
          },
        ],
      });

      await manager.startDownloadProcessing();

      const okRow = await prisma.download.findUniqueOrThrow({ where: { id: "sub-ok-job" } });
      expect(okRow.status).toBe("completed");
      const sidecarPath = path.join(
        path.dirname(okRow.filePath!),
        "Subtitled.Show.S01E01.deu.sdh.srt"
      );
      expect(await readFile(sidecarPath, "utf8")).toContain(
        "00:00:01,000 --> 00:00:03,500\nHallo Welt"
      );

      const brokenSubRow = await prisma.download.findUniqueOrThrow({
        where: { id: "sub-404-job" },
      });
      expect(brokenSubRow.status).toBe("completed");
      expect(await readFile(brokenSubRow.filePath!, "utf8")).toBe("synthetic-mp4-content-bytes");
    } finally {
      setStatfsImplementationForTests(null);
      await manager.shutdownDownloadProcessing();
      getDownloadWorkerState().shuttingDown = false;
      getDownloadWorkerState().drainRequested = false;
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
      if (pg) {
        await prisma.download.deleteMany();
        await prisma.config.deleteMany();
        await prisma.sourceEnrichment.deleteMany();
      }
      await prisma.$disconnect();
      delete (globalThis as { prisma?: unknown }).prisma;
      vi.unstubAllEnvs();
      vi.resetModules();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it(`writes lossless MKV container metadata across MP4, HLS, and YouTube and preserves tags after subtitle/audio passes on ${provider}`, async () => {
    const http = await import("node:http");
    const root = await mkdtemp(path.join(tmpdir(), "pingufunk-f33-mkv-meta-"));
    const pg = provider === "postgresql" ? new URL(pgUrl!) : null;
    pg?.searchParams.set("schema", "p17_source_workers");
    vi.stubEnv("DATABASE_URL", pg?.href ?? `file:${path.join(root, "jobs.sqlite")}`);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    vi.stubEnv("DOWNLOAD_TEMP_PATH", path.join(root, "incomplete"));
    const { ffmpegPath, ffprobePath } = await resolveTestFfmpegTools(root);
    vi.stubEnv("PINGUFUNK_FFMPEG_PATH", ffmpegPath);
    vi.stubEnv("PINGUFUNK_FFPROBE_PATH", ffprobePath);
    vi.resetModules();
    delete (globalThis as { prisma?: unknown }).prisma;
    expect(
      spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
        env: process.env,
        encoding: "utf8",
        timeout: 30000,
      }).status
    ).toBe(0);

    // Generate tiny synthetic MP4 fixtures via resolved ffmpeg (~1s, ultrafast).
    const fixtureMp4 = path.join(root, "fixture-av.mp4");
    const fixtureVideoOnly = path.join(root, "fixture-v.mp4");
    const fixtureAudioOnly = path.join(root, "fixture-a.mp4");
    expect(
      spawnSync(
        ffmpegPath,
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=size=160x90:rate=5",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:sample_rate=44100",
          "-t",
          "1",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-c:a",
          "aac",
          fixtureMp4,
        ],
        { encoding: "utf8", timeout: 20000 }
      ).status
    ).toBe(0);
    expect(
      spawnSync(
        ffmpegPath,
        ["-y", "-v", "error", "-i", fixtureMp4, "-an", "-c:v", "copy", fixtureVideoOnly],
        { encoding: "utf8", timeout: 10000 }
      ).status
    ).toBe(0);
    expect(
      spawnSync(
        ffmpegPath,
        ["-y", "-v", "error", "-i", fixtureMp4, "-vn", "-c:a", "copy", fixtureAudioOnly],
        { encoding: "utf8", timeout: 10000 }
      ).status
    ).toBe(0);

    const fixtureBytes = await readFile(fixtureMp4);
    const server = http.createServer((req, res) => {
      if (req.url === "/catalogue-ep.mp4" || req.url === "/uncatalogued-ep.mp4") {
        res.writeHead(200, { "Content-Length": String(fixtureBytes.length), ETag: '"mp4-real"' });
        res.end(fixtureBytes);
        return;
      }
      if (req.url === "/catalogue-sub.xml") {
        const ttml = `<?xml version="1.0" encoding="UTF-8"?><tt xmlns="http://www.w3.org/ns/ttml"><body><div><p begin="00:00:00.100" end="00:00:00.900"><span>Hallo Tag</span></p></div></body></tt>`;
        res.writeHead(200, { "Content-Type": "application/ttml+xml" });
        res.end(ttml);
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const probeMkv = (filePath: string) => {
      const res = spawnSync(
        ffprobePath,
        ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath],
        { encoding: "utf8", timeout: 10000 }
      );
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout) as {
        format?: { tags?: Record<string, string> };
        streams?: Array<{
          codec_type?: string;
          codec_name?: string;
          tags?: Record<string, string>;
        }>;
      };
      const lowerTags = Object.fromEntries(
        Object.entries(parsed.format?.tags ?? {}).map(([k, v]) => [k.toLowerCase(), v])
      );
      return { tags: lowerTags, streams: parsed.streams ?? [] };
    };

    const { prisma } = await import("../../src/lib/db");
    const { getCatalogueStore, resetCatalogueStore } = await import("../../src/catalogue/store");
    const { catalogueEntryId } = await import("../../src/catalogue/types");
    const manager = await import("../../src/server/download-manager");
    const { getDownloadWorkerState } = await import("../../src/server/download-worker-state");
    const { mergeVideoAudio, muxSubtitlesIntoMkv } = await import("../../src/transports/ffmpeg");

    try {
      await prisma.config.createMany({
        data: [
          { key: "download.path", value: root },
          { key: "download.convertToMkv", value: "true" },
          { key: "download.includeSubtitles", value: "true" },
        ],
      });

      const cataloguedUrl = `${baseUrl}/catalogue-ep.mp4`;
      const uncataloguedUrl = `${baseUrl}/uncatalogued-ep.mp4`;

      const store = getCatalogueStore();
      const entry = {
        channel: "ARD",
        topic: "Tatort",
        title: "Tatort Folge 1",
        description: "",
        duration: 5400,
        size: fixtureBytes.length,
        broadcastAt: Math.floor(Date.parse("2024-01-15T20:15:00Z") / 1000),
        catalogueUpdatedAt: Math.floor(Date.parse("2024-01-16T00:00:00Z") / 1000),
        urlWebsite: "https://www.ardmediathek.de/video/tatort-1",
        urlVideo: cataloguedUrl,
        urlVideoHd: "",
        urlVideoLow: "",
        urlSubtitle: `${baseUrl}/catalogue-sub.xml`,
        isNew: false,
      };
      await store.replaceAll([{ ...entry, id: catalogueEntryId(entry) }]);

      // Verify single-lookup metadata query on both SQLite and PostgreSQL.
      expect(await store.findDownloadMetadataByVideoUrl(cataloguedUrl)).toEqual({
        urlSubtitle: `${baseUrl}/catalogue-sub.xml`,
        channel: "ARD",
        broadcastAt: entry.broadcastAt,
        topic: "Tatort",
        title: "Tatort Folge 1",
      });

      await prisma.config.upsert({
        where: { key: "download.writeNfo" },
        create: { key: "download.writeNfo", value: "true" },
        update: { value: "true" },
      });
      const { clearSettingsCache: clearMetaSettingsCache } = await import("../../src/lib/settings");
      clearMetaSettingsCache();

      const germanSpec = createJobSpec({
        url: cataloguedUrl,
        transport: "mp4",
        audioLanguage: "de",
      });
      await prisma.download.createMany({
        data: [
          {
            id: "f33-mp4-catalogued",
            title: "Tatort.S01E01.1080p.WEB.h264-MED",
            category: "sonarr",
            url: cataloguedUrl,
            mediaExpectations: JSON.stringify(germanSpec),
            createdAt: new Date(100),
          },
          {
            id: "f33-mp4-uncatalogued",
            title: "Ohne.Katalog.S01E02.1080p.WEB.h264-MED",
            category: "sonarr",
            url: uncataloguedUrl,
            createdAt: new Date(200),
          },
        ],
      });

      await manager.startDownloadProcessing();

      // (a) Catalogued MP4 -> MKV: tags written + preserved across subtitle mux AND correctAudioLanguage!
      const catRow = await prisma.download.findUniqueOrThrow({
        where: { id: "f33-mp4-catalogued" },
      });
      expect(catRow.status).toBe("completed");
      expect(catRow.filePath?.endsWith(".mkv")).toBe(true);
      const catProbe = probeMkv(catRow.filePath!);
      expect(catProbe.tags.title).toBe("Tatort.S01E01.1080p.WEB.h264-MED");
      expect(catProbe.tags.date).toBe("2024-01-15");
      expect(catProbe.tags.comment).toBe("Sender: ARD");
      expect(catProbe.streams.some((s) => s.codec_type === "subtitle")).toBe(true);
      expect(catProbe.streams.find((s) => s.codec_type === "audio")?.tags?.language).toBe("deu");
      const nfoXml = await readFile(catRow.filePath!.replace(/\.mkv$/, ".nfo"), "utf8");
      expect(nfoXml).toContain("<title>Tatort Folge 1</title>");
      expect(nfoXml).toContain("<studio>ARD</studio>");

      // (c) Missing catalogue entry never fails/delays download; falls back to Download.title only.
      const uncatRow = await prisma.download.findUniqueOrThrow({
        where: { id: "f33-mp4-uncatalogued" },
      });
      expect(uncatRow.status).toBe("completed");
      const uncatProbe = probeMkv(uncatRow.filePath!);
      expect(uncatProbe.tags.title).toBe("Ohne.Katalog.S01E02.1080p.WEB.h264-MED");
      expect(uncatProbe.tags.date).toBeUndefined();
      expect(uncatProbe.tags.comment).toBeUndefined();

      // (a)+(b) HLS & YouTube mergeVideoAudio + muxSubtitlesIntoMkv preserve tags losslessly.
      const hlsOut = path.join(root, "hls-merged.mkv");
      const hlsRes = await mergeVideoAudio(
        fixtureVideoOnly,
        fixtureAudioOnly,
        hlsOut,
        undefined,
        false,
        "de",
        undefined,
        { title: "ZDF\nDoku\t2024", date: "2024-02-20", broadcaster: "ZDF" }
      );
      expect(hlsRes.success).toBe(true);

      const srtFile = path.join(root, "sub.srt");
      await writeFile(srtFile, "1\n00:00:00,100 --> 00:00:00,800\nHallo HLS\n", "utf8");
      const hlsWithSub = path.join(root, "hls-with-sub.mkv");
      const muxSubRes = await muxSubtitlesIntoMkv(hlsOut, hlsWithSub, [
        { path: srtFile, language: "deu", hearingImpaired: false, forced: false },
      ]);
      expect(muxSubRes.success).toBe(true);
      const hlsProbe = probeMkv(hlsWithSub);
      expect(hlsProbe.tags.title).toBe("ZDF Doku 2024");
      expect(hlsProbe.tags.date).toBe("2024-02-20");
      expect(hlsProbe.tags.comment).toBe("Sender: ZDF");
      expect(hlsProbe.streams.some((s) => s.codec_type === "subtitle")).toBe(true);

      // R4.4b: Appending a 2nd subtitle stream with existingSubtitleCount=1 preserves track 0 (deu) and tags track 1 (eng).
      const srtEnFile = path.join(root, "sub-en.srt");
      await writeFile(srtEnFile, "1\n00:00:00,100 --> 00:00:00,800\nHello HLS\n", "utf8");
      const hlsWithTwoSubs = path.join(root, "hls-with-two-subs.mkv");
      const muxSecondSub = await muxSubtitlesIntoMkv(
        hlsWithSub,
        hlsWithTwoSubs,
        [{ path: srtEnFile, language: "eng", hearingImpaired: false, forced: false }],
        undefined,
        undefined,
        1
      );
      expect(muxSecondSub.success).toBe(true);
      const twoSubsProbe = probeMkv(hlsWithTwoSubs);
      const subStreams = twoSubsProbe.streams.filter((s) => s.codec_type === "subtitle");
      expect(subStreams).toHaveLength(2);
      expect(subStreams[0]?.tags?.language).toBe("deu");
      expect(subStreams[1]?.tags?.language).toBe("eng");

      const ytOut = path.join(root, "yt-merged.mkv");
      const ytRes = await mergeVideoAudio(
        fixtureVideoOnly,
        fixtureAudioOnly,
        ytOut,
        undefined,
        false,
        undefined,
        undefined,
        { title: "YouTube.Doku.2025", date: "2025-04-01", broadcaster: "YouTube" }
      );
      expect(ytRes.success).toBe(true);
      const ytProbe = probeMkv(ytOut);
      expect(ytProbe.tags.title).toBe("YouTube.Doku.2025");
      expect(ytProbe.tags.date).toBe("2025-04-01");
      expect(ytProbe.tags.comment).toBe("Sender: YouTube");
    } finally {
      await manager.shutdownDownloadProcessing();
      getDownloadWorkerState().shuttingDown = false;
      getDownloadWorkerState().drainRequested = false;
      await resetCatalogueStore();
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
      if (pg) {
        await prisma.download.deleteMany();
        await prisma.config.deleteMany();
        await prisma.$executeRawUnsafe('DELETE FROM "CatalogueItem"');
        await prisma.$executeRawUnsafe('DELETE FROM "CatalogueSyncState"');
      }
      await prisma.$disconnect();
      delete (globalThis as { prisma?: unknown }).prisma;
      vi.unstubAllEnvs();
      vi.resetModules();
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);

  it(`forces lossless MKV muxing for YouTube VP9/Opus even with convertToMkv=false and loads legacy job_spec_v1 on ${provider}`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pingufunk-f42-yt-vp9-"));
    const pg = provider === "postgresql" ? new URL(pgUrl!) : null;
    pg?.searchParams.set("schema", "p17_source_workers");
    vi.stubEnv("DATABASE_URL", pg?.href ?? `file:${path.join(root, "jobs.sqlite")}`);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    const { ffmpegPath, ffprobePath } = await resolveTestFfmpegTools(root);
    vi.stubEnv("PINGUFUNK_FFMPEG_PATH", ffmpegPath);
    vi.stubEnv("PINGUFUNK_FFPROBE_PATH", ffprobePath);
    vi.resetModules();
    delete (globalThis as { prisma?: unknown }).prisma;
    expect(
      spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
        env: process.env,
        encoding: "utf8",
        timeout: 30000,
      }).status
    ).toBe(0);

    // Build tiny VP9 video + Opus audio WebM fixtures with resolved ffmpeg.
    const vp9Video = path.join(root, "vp9-video.webm");
    const opusAudio = path.join(root, "opus-audio.webm");
    expect(
      spawnSync(
        ffmpegPath,
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=size=160x90:rate=5",
          "-t",
          "0.6",
          "-c:v",
          "libvpx-vp9",
          "-b:v",
          "100k",
          vp9Video,
        ],
        { encoding: "utf8", timeout: 20000 }
      ).status
    ).toBe(0);
    expect(
      spawnSync(
        ffmpegPath,
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:sample_rate=48000",
          "-t",
          "0.6",
          "-c:a",
          "opus",
          "-strict",
          "-2",
          opusAudio,
        ],
        { encoding: "utf8", timeout: 20000 }
      ).status
    ).toBe(0);

    const expire = Math.floor(Date.now() / 1000) + 3600;
    const videoCdn = `https://rr1---sn-synthetic.googlevideo.com/videoplayback?expire=${expire}&itag=313`;
    const audioCdn = `https://rr1---sn-synthetic.googlevideo.com/videoplayback?expire=${expire}&itag=251-1`;
    const legacyVideoCdn = `https://rr1---sn-synthetic.googlevideo.com/videoplayback?expire=${expire}&itag=137`;
    const legacyAudioCdn = `https://rr1---sn-synthetic.googlevideo.com/videoplayback?expire=${expire}&itag=140-1`;
    const fakeYtdlp = path.join(root, "synthetic-ytdlp");
    await writeFile(
      fakeYtdlp,
      `#!${process.execPath}
process.stdout.write(JSON.stringify({
  id: "abcdefghijk",
  channel_id: "UCaaaaaaaaaaaaaaaaaaaaaa",
  duration: 120,
  availability: "public",
  formats: [
    { format_id: "313", url: ${JSON.stringify(videoCdn)}, protocol: "https", vcodec: "vp09.00.51.08", acodec: "none", width: 3840, height: 2160, fps: 30, filesize: 50000 },
    { format_id: "251-1", url: ${JSON.stringify(audioCdn)}, protocol: "https", vcodec: "none", acodec: "opus", language: "de", audio_channels: 2, abr: 160, filesize: 10000 },
    { format_id: "137", url: ${JSON.stringify(legacyVideoCdn)}, protocol: "https", vcodec: "avc1.640028", acodec: "none", width: 1280, height: 720, fps: 25, filesize: 20000 },
    { format_id: "140-1", url: ${JSON.stringify(legacyAudioCdn)}, protocol: "https", vcodec: "none", acodec: "mp4a.40.2", language: "de", audio_channels: 2, abr: 128, filesize: 8000 }
  ]
}));
`,
      { mode: 0o755 }
    );

    const { prisma } = await import("../../src/lib/db");
    const { clearSettingsCache } = await import("../../src/lib/settings");
    const { parseJobSpec, serializeJobSpec } = await import("../../src/lib/job-spec");
    const { youtubeDownloadAdapter } = await import("../../src/transports/youtube");
    const { resolveYoutubeMedia } = await import("../../src/sources/registry");
    const { youtubeWatchUrl } = await import("../../src/lib/youtube-source");
    const downloadTransfer = await import("../../src/transports/download-transfer");
    const stagingDir = path.join(root, "staging");
    await mkdir(stagingDir, { recursive: true });

    try {
      vi.stubEnv("PINGUFUNK_YTDLP_PATH", fakeYtdlp);
      await prisma.config.deleteMany();
      await prisma.download.deleteMany();
      await prisma.config.createMany({
        data: [{ key: "download.convertToMkv", value: "false" }],
      });
      clearSettingsCache();

      // 1. Historical job_spec_v1 row without vcodec/acodec loads from DB and verifies cleanly
      const legacySpec = syntheticYoutubeExpectations();
      await prisma.download.create({
        data: {
          id: "f42-legacy-yt",
          title: "Legacy.YouTube.S01E01.720p.WEB.h264-MEDiATHEK",
          url: youtubeWatchUrl(legacySpec.youtubeRef!),
          category: "sonarr",
          status: "queued",
          mediaExpectations: serializeJobSpec(legacySpec),
        },
      });
      const storedLegacy = await prisma.download.findUniqueOrThrow({
        where: { id: "f42-legacy-yt" },
      });
      const parsedLegacy = parseJobSpec(storedLegacy.mediaExpectations);
      expect(parsedLegacy?.youtubeRef?.selection.vcodec).toBeUndefined();
      const legacyRef = parsedLegacy!.youtubeRef!;
      expect(parsedLegacy?.audioLanguage).toBe("de");
      await expect(
        resolveYoutubeMedia(legacyRef, new AbortController().signal, legacyRef.selection)
      ).resolves.toMatchObject({
        selection: expect.objectContaining({
          videoFormat: legacyRef.selection.videoFormat,
          audioFormat: legacyRef.selection.audioFormat,
          language: "de",
        }),
      });

      // 2. 4K VP9 + Opus transfer forces lossless .mkv even when getContainer() returns "mp4"
      const downloadSpy = vi
        .spyOn(downloadTransfer, "downloadFile")
        .mockImplementation(async (url, destPath) => {
          const src = url === videoCdn ? vp9Video : opusAudio;
          await writeFile(destPath, await readFile(src));
          return null;
        });

      const vp9Ref = {
        ...syntheticYoutubeSource(),
        selection: {
          videoFormat: "313",
          audioFormat: "251-1",
          audioTrack: "251-1",
          language: "de",
          width: 3840,
          height: 2160,
          duration: 120,
          vcodec: "vp9" as const,
          acodec: "opus" as const,
        },
      };
      const artifact = await youtubeDownloadAdapter.transfer(vp9Ref, {
        stagingDirectory: stagingDir,
        filename: "UltraHD.Doku.2026.2160p.WEB.VP9-MEDiATHEK",
        expectations: null,
        signal: new AbortController().signal,
        getContainer: async () => "mp4",
        onProgress: async () => {},
        mkvMetadata: { title: "UltraHD Doku 2026", date: "2026-04-01", broadcaster: "YouTube" },
      });
      expect(downloadSpy).toHaveBeenCalledTimes(2);
      expect(artifact.extension).toBe(".mkv");
      expect(artifact.path.endsWith(".mkv")).toBe(true);

      const probe = spawnSync(
        ffprobePath,
        ["-v", "error", "-show_format", "-show_streams", "-print_format", "json", artifact.path],
        { encoding: "utf8", timeout: 10000 }
      );
      expect(probe.status).toBe(0);
      const parsedProbe = JSON.parse(probe.stdout) as {
        format: { tags?: Record<string, string> };
        streams: Array<{ codec_type: string; codec_name: string }>;
      };
      const lowerTags = Object.fromEntries(
        Object.entries(parsedProbe.format.tags ?? {}).map(([k, v]) => [k.toLowerCase(), v])
      );
      expect(parsedProbe.streams.find((s) => s.codec_type === "video")?.codec_name).toBe("vp9");
      expect(parsedProbe.streams.find((s) => s.codec_type === "audio")?.codec_name).toBe("opus");
      expect(lowerTags.title).toBe("UltraHD Doku 2026");
      expect(lowerTags.date).toBe("2026-04-01");
      expect(lowerTags.comment).toBe("Sender: YouTube");
    } finally {
      vi.restoreAllMocks();
      if (pg) {
        await prisma.download.deleteMany();
        await prisma.config.deleteMany();
      }
      await prisma.$disconnect();
      delete (globalThis as { prisma?: unknown }).prisma;
      vi.unstubAllEnvs();
      vi.resetModules();
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);

  it(`persists YouTube OV + editorial VTT subtitles in SourceEnrichment, serves LanguagePolicy live, and muxes eng audio + deu SRT into MKV on ${provider}`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pingufunk-f43-yt-lang-sub-"));
    const pg = provider === "postgresql" ? new URL(pgUrl!) : null;
    pg?.searchParams.set("schema", "p17_source_workers");
    vi.stubEnv("DATABASE_URL", pg?.href ?? `file:${path.join(root, "jobs.sqlite")}`);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    vi.stubEnv("DOWNLOAD_TEMP_PATH", path.join(root, "incomplete"));
    const { ffmpegPath, ffprobePath } = await resolveTestFfmpegTools(root);
    vi.stubEnv("PINGUFUNK_FFMPEG_PATH", ffmpegPath);
    vi.stubEnv("PINGUFUNK_FFPROBE_PATH", ffprobePath);
    vi.resetModules();
    delete (globalThis as { prisma?: unknown }).prisma;
    expect(
      spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
        env: process.env,
        encoding: "utf8",
        timeout: 30000,
      }).status
    ).toBe(0);

    // Build tiny H264 video-only + AAC audio-only fixtures via resolved ffmpeg.
    const fixtureVideo = path.join(root, "yt-en-video.mp4");
    const fixtureAudio = path.join(root, "yt-en-audio.m4a");
    expect(
      spawnSync(
        ffmpegPath,
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=size=160x90:rate=5",
          "-t",
          "0.6",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          fixtureVideo,
        ],
        { encoding: "utf8", timeout: 20000 }
      ).status
    ).toBe(0);
    expect(
      spawnSync(
        ffmpegPath,
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:sample_rate=44100",
          "-t",
          "0.6",
          "-c:a",
          "aac",
          fixtureAudio,
        ],
        { encoding: "utf8", timeout: 20000 }
      ).status
    ).toBe(0);

    const expire = Math.floor(Date.now() / 1000) + 3600;
    const videoCdn = `https://rr1---sn-synthetic.googlevideo.com/videoplayback?expire=${expire}&itag=137`;
    const audioCdn = `https://rr1---sn-synthetic.googlevideo.com/videoplayback?expire=${expire}&itag=140-en`;
    const editorialDeVttUrl = "https://timedtext.example.invalid/editorial-de.vtt";
    const autoDeVttUrl = "https://timedtext.example.invalid/auto-de.vtt";
    const fakeYtdlp = path.join(root, "synthetic-ytdlp");
    await writeFile(
      fakeYtdlp,
      `#!${process.execPath}
process.stdout.write(JSON.stringify({
  id: "abcdefghijk",
  channel_id: "UCaaaaaaaaaaaaaaaaaaaaaa",
  duration: 120,
  availability: "public",
  formats: [
    { format_id: "137", url: ${JSON.stringify(videoCdn)}, protocol: "https", vcodec: "avc1.640028", acodec: "none", width: 1920, height: 1080, fps: 25, filesize: 20000 },
    { format_id: "140-en", url: ${JSON.stringify(audioCdn)}, protocol: "https", vcodec: "none", acodec: "mp4a.40.2", language: "en", audio_channels: 2, abr: 128, filesize: 8000 }
  ],
  subtitles: {
    de: [{ ext: "vtt", url: ${JSON.stringify(editorialDeVttUrl)}, name: "Deutsch" }]
  },
  automatic_captions: {
    de: [{ ext: "vtt", url: ${JSON.stringify(autoDeVttUrl)}, name: "Deutsch (automatisch)" }]
  }
}));
`,
      { mode: 0o755 }
    );

    const { prisma } = await import("../../src/lib/db");
    const { clearSettingsCache } = await import("../../src/lib/settings");
    const { youtubeSource } = await import("../../src/sources/youtube");
    const { getStoredEnrichment, saveStoredEnrichment } =
      await import("../../src/sources/enrichment-store");
    const { applyStoredFacts } = await import("../../src/sources/facts-hydration");
    const { selectLanguageVariants } = await import("../../src/lib/language-editions");
    const { DEFAULT_LANGUAGE_POLICY } = await import("../../src/lib/language-policy");
    const { buildReleaseJobSpec, serializeJobSpec } = await import("../../src/lib/job-spec");
    const { youtubeWatchUrl } = await import("../../src/lib/youtube-source");
    const downloadTransfer = await import("../../src/transports/download-transfer");
    const manager = await import("../../src/server/download-manager");
    const { getDownloadWorkerState } = await import("../../src/server/download-worker-state");
    const { setHostLookupImplementationForTests } = await import("../../src/lib/ip-safety");
    setHostLookupImplementationForTests(async () => [{ address: "93.184.216.34", family: 4 }]);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const target = String(input);
      if (target === editorialDeVttUrl) {
        return new Response(
          "WEBVTT\n\n00:00:00.100 --> 00:00:00.500\nRedaktioneller Untertitel\n",
          {
            status: 200,
            headers: { "content-type": "text/vtt; charset=utf-8" },
          }
        );
      }
      throw new Error(`Unexpected fetch URL: ${target}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      vi.stubEnv("PINGUFUNK_YTDLP_PATH", fakeYtdlp);
      await prisma.config.deleteMany();
      await prisma.download.deleteMany();
      await prisma.sourceEnrichment.deleteMany();
      await prisma.config.createMany({
        data: [
          { key: "download.path", value: path.join(root, "complete") },
          { key: "download.convertToMkv", value: "true" },
          { key: "download.includeSubtitles", value: "true" },
          { key: "download.parallel.youtube", value: "1" },
        ],
      });
      clearSettingsCache();

      const baseIdentity = {
        version: 1 as const,
        family: "youtube" as const,
        videoId: "abcdefghijk",
        channelId: "UCaaaaaaaaaaaaaaaaaaaaaa",
        playlistId: "PLsynthetic123456",
        mappingRevision: "a".repeat(64),
        programme: { kind: "series" as const, targetId: 42, season: 1, episode: 1 },
        originalTitle: "English Docu S01E01",
      };
      const watchUrl = youtubeWatchUrl(baseIdentity);
      const rawItem = {
        channel: "YouTube",
        topic: "English Docu",
        title: "English Docu S01E01",
        description: "Synthetic English YouTube episode with editorial German VTT",
        filmlisteTimestamp: 1_700_000_000,
        duration: 120,
        size: 0,
        sourceProviderId: "youtube" as const,
        sourceRef: baseIdentity,
        url_website: watchUrl,
        url_video: "",
        url_video_low: "",
        url_video_hd: "",
      };

      // 1. Enrich + persist in SourceEnrichment (never poisoned as unavailable)
      const facts = await youtubeSource.enrich(rawItem, {});
      expect(facts).not.toBeNull();
      expect(facts!.status).toBe("ok");
      expect(facts!.audioLanguage).toBe("en");
      expect(facts!.originalVersion).toBe(true);
      await saveStoredEnrichment(watchUrl, facts!);

      const stored = await getStoredEnrichment(watchUrl);
      expect(stored).not.toBeNull();
      expect(stored!.status).toBe("ok");
      expect(stored!.audioLanguage).toBe("en");
      expect(stored!.originalVersion).toBe(true);
      expect(stored!.subtitleLanguagesJson).toBe('["de"]');
      expect(stored!.extraJson).toContain(editorialDeVttUrl);
      expect(stored!.extraJson).not.toContain(autoDeVttUrl);

      // 2. Live LanguagePolicy switching works immediately from warm SourceEnrichment cache
      const hydrated = applyStoredFacts(rawItem, stored!, watchUrl);
      expect(selectLanguageVariants([hydrated], DEFAULT_LANGUAGE_POLICY)).toHaveLength(0);
      expect(
        selectLanguageVariants([hydrated], {
          ...DEFAULT_LANGUAGE_POLICY,
          includeGermanSubtitleOnly: true,
        })
      ).toHaveLength(1);
      // Pure OV without German subtitles is controlled by includeOriginalAudio
      const pureOv = { ...hydrated, subtitleLanguage: undefined, subtitleLanguages: undefined };
      expect(selectLanguageVariants([pureOv], DEFAULT_LANGUAGE_POLICY)).toHaveLength(0);
      expect(
        selectLanguageVariants([pureOv], {
          ...DEFAULT_LANGUAGE_POLICY,
          includeOriginalAudio: true,
        })
      ).toHaveLength(1);

      // 3. Real worker download muxes eng audio + editorial deu SRT into final MKV
      vi.spyOn(downloadTransfer, "downloadFile").mockImplementation(async (url, destPath) => {
        const src = url === videoCdn ? fixtureVideo : fixtureAudio;
        await writeFile(destPath, await readFile(src));
        return null;
      });
      const jobSpec = buildReleaseJobSpec(hydrated, watchUrl);
      expect(jobSpec.audioLanguage).toBe("en");
      await prisma.download.create({
        data: {
          id: "f43-yt-en-sub",
          title: "English.Docu.S01E01.OV.1080p.WEB.h264-MEDiATHEK",
          url: watchUrl,
          category: "sonarr",
          status: "queued",
          mediaExpectations: serializeJobSpec(jobSpec),
        },
      });

      await manager.startDownloadProcessing();

      const done = await prisma.download.findUniqueOrThrow({ where: { id: "f43-yt-en-sub" } });
      expect(done.status).toBe("completed");
      expect(done.filePath?.endsWith(".mkv")).toBe(true);
      expect(fetchMock).toHaveBeenCalledWith(editorialDeVttUrl, expect.anything());
      expect(fetchMock).not.toHaveBeenCalledWith(autoDeVttUrl, expect.anything());

      const probe = spawnSync(
        ffprobePath,
        ["-v", "error", "-show_streams", "-print_format", "json", done.filePath!],
        { encoding: "utf8", timeout: 10000 }
      );
      expect(probe.status).toBe(0);
      const { streams } = JSON.parse(probe.stdout) as {
        streams: Array<{ codec_type: string; codec_name: string; tags?: Record<string, string> }>;
      };
      const audioStream = streams.find((s) => s.codec_type === "audio");
      const subStream = streams.find((s) => s.codec_type === "subtitle");
      expect(audioStream?.tags?.language).toBe("eng");
      expect(subStream?.codec_name).toBe("subrip");
      expect(subStream?.tags?.language).toBe("deu");
    } finally {
      setHostLookupImplementationForTests(null);
      await manager.shutdownDownloadProcessing();
      getDownloadWorkerState().shuttingDown = false;
      getDownloadWorkerState().drainRequested = false;
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      if (pg) {
        await prisma.download.deleteMany();
        await prisma.config.deleteMany();
        await prisma.sourceEnrichment.deleteMany();
      }
      await prisma.$disconnect();
      delete (globalThis as { prisma?: unknown }).prisma;
      vi.unstubAllEnvs();
      vi.resetModules();
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);

  it(`muxes ARD dual-audio MKV (deu default + fra non-default + subtitles + tags), skips when disabled, and falls back on OV 404 on ${provider}`, async () => {
    const http = await import("node:http");
    const { readdir } = await import("node:fs/promises");
    const root = await mkdtemp(path.join(tmpdir(), "pingufunk-f44-ard-dualaudio-"));
    const pg = provider === "postgresql" ? new URL(pgUrl!) : null;
    pg?.searchParams.set("schema", "p17_source_workers");
    vi.stubEnv("DATABASE_URL", pg?.href ?? `file:${path.join(root, "jobs.sqlite")}`);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    vi.stubEnv("DOWNLOAD_TEMP_PATH", path.join(root, "incomplete"));
    const { ffmpegPath, ffprobePath } = await resolveTestFfmpegTools(root);
    vi.stubEnv("PINGUFUNK_FFMPEG_PATH", ffmpegPath);
    vi.stubEnv("PINGUFUNK_FFPROBE_PATH", ffprobePath);
    vi.resetModules();
    delete (globalThis as { prisma?: unknown }).prisma;
    expect(
      spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
        env: process.env,
        encoding: "utf8",
        timeout: 30000,
      }).status
    ).toBe(0);

    // Main DE MP4 (320x180) vs tiny OV MP4 (160x90) so we prove video keeps main resolution.
    const mainDeMp4 = path.join(root, "ard-main-de.mp4");
    const smallOvMp4 = path.join(root, "ard-small-fr.mp4");
    expect(
      spawnSync(
        ffmpegPath,
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=size=320x180:rate=5",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:sample_rate=44100",
          "-t",
          "0.6",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-c:a",
          "aac",
          mainDeMp4,
        ],
        { encoding: "utf8", timeout: 20000 }
      ).status
    ).toBe(0);
    expect(
      spawnSync(
        ffmpegPath,
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=size=160x90:rate=5",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=660:sample_rate=44100",
          "-t",
          "0.6",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-c:a",
          "aac",
          smallOvMp4,
        ],
        { encoding: "utf8", timeout: 20000 }
      ).status
    ).toBe(0);

    const mainBytes = await readFile(mainDeMp4);
    const ovBytes = await readFile(smallOvMp4);
    const ovRequests: string[] = [];
    const server = http.createServer((req, res) => {
      if (
        req.url === "/main-de.mp4" ||
        req.url === "/main-de-no-ov.mp4" ||
        req.url === "/main-de-404-ov.mp4"
      ) {
        res.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": String(mainBytes.length),
        });
        res.end(mainBytes);
        return;
      }
      if (req.url === "/small-ov-fr.mp4") {
        ovRequests.push(req.url);
        res.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": String(ovBytes.length),
        });
        res.end(ovBytes);
        return;
      }
      if (req.url === "/missing-ov-fr.mp4") {
        ovRequests.push(req.url);
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      if (req.url === "/sub-de.vtt") {
        res.writeHead(200, { "content-type": "text/vtt; charset=utf-8" });
        res.end("WEBVTT\n\n00:00:00.100 --> 00:00:00.500\nARD Untertitel\n");
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    const mainUrl = `${base}/main-de.mp4`;
    const mainNoOvUrl = `${base}/main-de-no-ov.mp4`;
    const main404OvUrl = `${base}/main-de-404-ov.mp4`;
    const ovOkUrl = `${base}/small-ov-fr.mp4`;
    const ovMissingUrl = `${base}/missing-ov-fr.mp4`;
    const subUrl = `${base}/sub-de.vtt`;

    const { prisma } = await import("../../src/lib/db");
    const { clearSettingsCache } = await import("../../src/lib/settings");
    const { saveStoredEnrichment } = await import("../../src/sources/enrichment-store");
    const { getCatalogueStore, resetCatalogueStore } = await import("../../src/catalogue/store");
    const { catalogueEntryId } = await import("../../src/catalogue/types");
    const { serializeJobSpec } = await import("../../src/lib/job-spec");
    const manager = await import("../../src/server/download-manager");
    const { getDownloadWorkerState } = await import("../../src/server/download-worker-state");

    const probeFile = (filePath: string) => {
      const res = spawnSync(
        ffprobePath,
        ["-v", "error", "-show_format", "-show_streams", "-print_format", "json", filePath],
        { encoding: "utf8", timeout: 10000 }
      );
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout) as {
        format: { tags?: Record<string, string> };
        streams: Array<{
          codec_type: string;
          codec_name: string;
          width?: number;
          height?: number;
          disposition?: { default?: number };
          tags?: Record<string, string>;
        }>;
      };
      return {
        tags: Object.fromEntries(
          Object.entries(parsed.format.tags ?? {}).map(([k, v]) => [k.toLowerCase(), v])
        ),
        streams: parsed.streams,
      };
    };

    try {
      await prisma.config.deleteMany();
      await prisma.download.deleteMany();
      await prisma.sourceEnrichment.deleteMany();
      await resetCatalogueStore();
      const store = getCatalogueStore();
      const ardEntry = {
        channel: "ARD",
        topic: "Spielfilm",
        title: "Klassiker",
        description: "Synthetic ARD film",
        duration: 5400,
        size: mainBytes.length,
        broadcastAt: Math.floor(Date.parse("2025-11-10T20:15:00Z") / 1000),
        catalogueUpdatedAt: Math.floor(Date.parse("2025-11-11T00:00:00Z") / 1000),
        urlWebsite: "https://www.ardmediathek.de/video/synthetic",
        urlVideo: mainUrl,
        urlVideoHd: mainUrl,
        urlVideoLow: "",
        urlSubtitle: subUrl,
        isNew: false,
      };
      await store.replaceAll([{ ...ardEntry, id: catalogueEntryId(ardEntry) }]);

      await saveStoredEnrichment(mainUrl, {
        sourceModule: "ard",
        audioLanguage: "de",
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        subtitleTracks: [{ url: subUrl, language: "deu", format: "vtt" }],
        audioTracks: [
          { language: "fr", kind: "original", url: ovOkUrl, label: "Originalton (Französisch)" },
        ],
        status: "ok",
      });
      await saveStoredEnrichment(mainNoOvUrl, {
        sourceModule: "ard",
        audioLanguage: "de",
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        audioTracks: [
          { language: "fr", kind: "original", url: ovOkUrl, label: "Originalton (Französisch)" },
        ],
        status: "ok",
      });
      await saveStoredEnrichment(main404OvUrl, {
        sourceModule: "ard",
        audioLanguage: "de",
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        subtitleTracks: [{ url: subUrl, language: "deu", format: "vtt" }],
        audioTracks: [
          {
            language: "fr",
            kind: "original",
            url: ovMissingUrl,
            label: "Originalton (Französisch)",
          },
        ],
        status: "ok",
      });

      const deSpec = serializeJobSpec(
        createJobSpec({ url: mainUrl, transport: "mp4", audioLanguage: "de" })
      );

      // (c) includeOriginalAudio = false -> zero OV download requests
      await prisma.config.createMany({
        data: [
          { key: "download.path", value: path.join(root, "complete") },
          { key: "download.convertToMkv", value: "true" },
          { key: "download.includeSubtitles", value: "true" },
          { key: "download.includeOriginalAudio", value: "false" },
          { key: "download.parallel.mp4", value: "1" },
        ],
      });
      clearSettingsCache();
      await prisma.download.create({
        data: {
          id: "f44-disabled-job",
          title: "ARD.Film.NoOV.2025.1080p.WEB.h264-MED",
          url: mainNoOvUrl,
          category: "radarr",
          status: "queued",
          mediaExpectations: deSpec,
        },
      });
      await manager.startDownloadProcessing();
      const disabledDone = await prisma.download.findUniqueOrThrow({
        where: { id: "f44-disabled-job" },
      });
      expect(disabledDone.status).toBe("completed");
      expect(ovRequests).toHaveLength(0);
      expect(
        probeFile(disabledDone.filePath!).streams.filter((s) => s.codec_type === "audio")
      ).toHaveLength(1);

      // (b) + (d) includeOriginalAudio = true -> dual-audio MKV on OK OV, graceful DE MKV fallback on 404 OV
      await prisma.config.update({
        where: { key: "download.includeOriginalAudio" },
        data: { value: "true" },
      });
      clearSettingsCache();
      await prisma.download.createMany({
        data: [
          {
            id: "f44-dual-ok",
            title: "ARD.Film.DualAudio.2025.1080p.WEB.h264-MED",
            url: mainUrl,
            category: "radarr",
            status: "queued",
            mediaExpectations: deSpec,
            createdAt: new Date(100),
          },
          {
            id: "f44-dual-404",
            title: "ARD.Film.Fallback404.2025.1080p.WEB.h264-MED",
            url: main404OvUrl,
            category: "radarr",
            status: "queued",
            mediaExpectations: deSpec,
            createdAt: new Date(200),
          },
        ],
      });
      await manager.startDownloadProcessing();

      const dualDone = await prisma.download.findUniqueOrThrow({ where: { id: "f44-dual-ok" } });
      expect(dualDone.status).toBe("completed");
      expect(dualDone.filePath?.endsWith(".mkv")).toBe(true);
      const dualProbe = probeFile(dualDone.filePath!);
      const videoStream = dualProbe.streams.find((s) => s.codec_type === "video");
      const audioStreams = dualProbe.streams.filter((s) => s.codec_type === "audio");
      const subStream = dualProbe.streams.find((s) => s.codec_type === "subtitle");
      // Video comes from main MP4 (320x180), NOT tiny OV MP4 (160x90)
      expect(videoStream?.width).toBe(320);
      expect(videoStream?.height).toBe(180);
      expect(audioStreams).toHaveLength(2);
      expect(audioStreams[0].tags?.language).toBe("deu");
      expect(audioStreams[0].tags?.title).toBe("Deutsch");
      expect(audioStreams[0].disposition?.default).toBe(1);
      expect(audioStreams[1].tags?.language).toBe("fra");
      expect(audioStreams[1].disposition?.default).toBe(0);
      expect(subStream?.codec_name).toBe("subrip");
      expect(subStream?.tags?.language).toBe("deu");
      expect(dualProbe.tags.title).toBe("ARD.Film.DualAudio.2025.1080p.WEB.h264-MED");
      expect(dualProbe.tags.date).toBe("2025-11-10");
      expect(dualProbe.tags.comment).toBe("Sender: ARD");

      // (d) 404 OV fallback still produces valid single-track German MKV with subtitles and no leftover temp files
      const fallbackDone = await prisma.download.findUniqueOrThrow({
        where: { id: "f44-dual-404" },
      });
      expect(fallbackDone.status).toBe("completed");
      const fallbackProbe = probeFile(fallbackDone.filePath!);
      expect(fallbackProbe.streams.filter((s) => s.codec_type === "audio")).toHaveLength(1);
      expect(fallbackProbe.streams.some((s) => s.codec_type === "subtitle")).toBe(true);
      expect([...ovRequests].sort()).toEqual(["/missing-ov-fr.mp4", "/small-ov-fr.mp4"]);

      // Verify zero temp OV files remain anywhere in incomplete staging
      const tempEntries = await readdir(path.join(root, "incomplete")).catch(() => []);
      expect(tempEntries).toEqual([]);
    } finally {
      await manager.shutdownDownloadProcessing();
      getDownloadWorkerState().shuttingDown = false;
      getDownloadWorkerState().drainRequested = false;
      await resetCatalogueStore();
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
      if (pg) {
        await prisma.download.deleteMany();
        await prisma.config.deleteMany();
        await prisma.sourceEnrichment.deleteMany();
        await prisma.$executeRawUnsafe('DELETE FROM "CatalogueItem"');
        await prisma.$executeRawUnsafe('DELETE FROM "CatalogueSyncState"');
      }
      await prisma.$disconnect();
      delete (globalThis as { prisma?: unknown }).prisma;
      vi.unstubAllEnvs();
      vi.resetModules();
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);

  it(`muxes ZDF progressive MP4 dual-audio MKV (deu default + eng non-default + subtitles + tags), skips when disabled, and falls back on OV 404 on ${provider}`, async () => {
    const http = await import("node:http");
    const { readdir } = await import("node:fs/promises");
    const root = await mkdtemp(path.join(tmpdir(), "pingufunk-o32-zdf-dualaudio-"));
    const pg = provider === "postgresql" ? new URL(pgUrl!) : null;
    pg?.searchParams.set("schema", "p17_source_workers");
    vi.stubEnv("DATABASE_URL", pg?.href ?? `file:${path.join(root, "jobs.sqlite")}`);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    vi.stubEnv("DOWNLOAD_TEMP_PATH", path.join(root, "incomplete"));
    const { ffmpegPath, ffprobePath } = await resolveTestFfmpegTools(root);
    vi.stubEnv("PINGUFUNK_FFMPEG_PATH", ffmpegPath);
    vi.stubEnv("PINGUFUNK_FFPROBE_PATH", ffprobePath);
    vi.resetModules();
    delete (globalThis as { prisma?: unknown }).prisma;
    expect(
      spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
        env: process.env,
        encoding: "utf8",
        timeout: 30000,
      }).status
    ).toBe(0);

    // Main ZDF DE MP4 (320x180) vs smallest OV MP4 (160x90) to prove video keeps main resolution.
    const mainDeMp4 = path.join(root, "zdf-main-de.mp4");
    const smallOvMp4 = path.join(root, "zdf-small-en.mp4");
    expect(
      spawnSync(
        ffmpegPath,
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=size=320x180:rate=5",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:sample_rate=44100",
          "-t",
          "0.6",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-c:a",
          "aac",
          mainDeMp4,
        ],
        { encoding: "utf8", timeout: 20000 }
      ).status
    ).toBe(0);
    expect(
      spawnSync(
        ffmpegPath,
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=size=160x90:rate=5",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=660:sample_rate=44100",
          "-t",
          "0.6",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-c:a",
          "aac",
          smallOvMp4,
        ],
        { encoding: "utf8", timeout: 20000 }
      ).status
    ).toBe(0);

    const mainBytes = await readFile(mainDeMp4);
    const ovBytes = await readFile(smallOvMp4);
    const ovRequests: string[] = [];
    const server = http.createServer((req, res) => {
      if (
        req.url === "/zdf_a1a2_6628k_p61v17.mp4" ||
        req.url === "/zdf_a1a2_no_ov_6628k_p61v17.mp4" ||
        req.url === "/zdf_a1a2_404_ov_6628k_p61v17.mp4"
      ) {
        res.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": String(mainBytes.length),
        });
        res.end(mainBytes);
        return;
      }
      if (req.url === "/zdf_a3a4_808k_p11v17.mp4") {
        ovRequests.push(req.url);
        res.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": String(ovBytes.length),
        });
        res.end(ovBytes);
        return;
      }
      if (req.url === "/zdf_a3a4_missing_808k_p11v17.mp4") {
        ovRequests.push(req.url);
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      if (req.url === "/zdf-sub-de.vtt") {
        res.writeHead(200, { "content-type": "text/vtt; charset=utf-8" });
        res.end("WEBVTT\n\n00:00:00.100 --> 00:00:00.500\nZDF Untertitel\n");
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    const mainUrl = `${base}/zdf_a1a2_6628k_p61v17.mp4`;
    const mainNoOvUrl = `${base}/zdf_a1a2_no_ov_6628k_p61v17.mp4`;
    const main404OvUrl = `${base}/zdf_a1a2_404_ov_6628k_p61v17.mp4`;
    const ovOkUrl = `${base}/zdf_a3a4_808k_p11v17.mp4`;
    const ovMissingUrl = `${base}/zdf_a3a4_missing_808k_p11v17.mp4`;
    const subUrl = `${base}/zdf-sub-de.vtt`;

    const { prisma } = await import("../../src/lib/db");
    const { clearSettingsCache } = await import("../../src/lib/settings");
    const { zdfSource } = await import("../../src/sources/zdf");
    const { getStoredEnrichment, saveStoredEnrichment } =
      await import("../../src/sources/enrichment-store");
    const { getCatalogueStore, resetCatalogueStore } = await import("../../src/catalogue/store");
    const { catalogueEntryId } = await import("../../src/catalogue/types");
    const { serializeJobSpec } = await import("../../src/lib/job-spec");
    const manager = await import("../../src/server/download-manager");
    const { getDownloadWorkerState } = await import("../../src/server/download-worker-state");

    const probeFile = (filePath: string) => {
      const res = spawnSync(
        ffprobePath,
        ["-v", "error", "-show_format", "-show_streams", "-print_format", "json", filePath],
        { encoding: "utf8", timeout: 10000 }
      );
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout) as {
        format: { tags?: Record<string, string> };
        streams: Array<{
          codec_type: string;
          codec_name: string;
          width?: number;
          height?: number;
          disposition?: { default?: number };
          tags?: Record<string, string>;
        }>;
      };
      return {
        tags: Object.fromEntries(
          Object.entries(parsed.format.tags ?? {}).map(([k, v]) => [k.toLowerCase(), v])
        ),
        streams: parsed.streams,
      };
    };

    try {
      await prisma.config.deleteMany();
      await prisma.download.deleteMany();
      await prisma.sourceEnrichment.deleteMany();
      await resetCatalogueStore();

      // 1. Real zdfSource.enrich -> SourceEnrichment DB persistence selects _808k_ OV (never _6628k_ or AD).
      const zdfWebsite = "https://www.zdf.de/filme/london-thriller-100";
      const zdfMainHttps =
        "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/london/1/london_a1a2_6628k_p61v17.mp4";
      const zdfOv6628Https =
        "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/london/1/london_a3a4_6628k_p61v17.mp4";
      const zdfOv808Https =
        "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/london/1/london_a3a4_808k_p11v17.mp4";
      const zdfAd400Https =
        "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/london/1/london_a5a6_400k_p10v17.mp4";
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof globalThis.fetch>(async (input) => {
          const href = String(input);
          if (href === zdfWebsite) {
            return new Response(
              `<script id="__NEXT_DATA__" type="application/json">{"props":{"ptmd":"https://api.zdf.de/tmd/2/ngplayer_2_5/vod/ptmd/mediathek/london"}}</script>`,
              { status: 200 }
            );
          }
          return Response.json({
            documentId: "london",
            status: { statusCode: "ok" },
            attributes: { endDate: "2099-01-01T00:00:00Z", originalLanguage: "eng" },
            priorityList: [
              {
                formitaeten: [
                  {
                    mimeType: "video/mp4",
                    qualities: [
                      {
                        width: 1920,
                        height: 1080,
                        audio: {
                          tracks: [
                            { uri: zdfMainHttps, language: "deu", class: "main" },
                            { uri: zdfOv6628Https, language: "eng", class: "ot" },
                          ],
                        },
                      },
                      {
                        width: 640,
                        height: 360,
                        audio: { tracks: [{ uri: zdfOv808Https, language: "eng", class: "ot" }] },
                      },
                      {
                        width: 426,
                        height: 240,
                        audio: { tracks: [{ uri: zdfAd400Https, language: "deu", class: "ad" }] },
                      },
                    ],
                  },
                ],
              },
            ],
            captions: [],
          });
        })
      );
      const zdfFacts = await zdfSource.enrich(
        {
          channel: "ZDF",
          topic: "Spielfilm",
          title: "London Thriller",
          description: "",
          filmlisteTimestamp: 1_750_000_000,
          duration: 5400,
          size: 1_500_000_000,
          url_website: zdfWebsite,
          url_video_hd: zdfMainHttps,
          url_video: "",
          url_video_low: "",
        },
        {}
      );
      vi.unstubAllGlobals();
      expect(zdfFacts).not.toBeNull();
      expect(zdfFacts!.audioTracks).toEqual([
        {
          language: "eng",
          kind: "original",
          url: zdfOv808Https,
          label: "Originalton (Englisch)",
        },
      ]);
      await saveStoredEnrichment(zdfMainHttps, zdfFacts!);
      const persistedZdf = await getStoredEnrichment(zdfMainHttps);
      expect(JSON.parse(persistedZdf?.extraJson ?? "{}").audioTracks).toEqual(
        zdfFacts!.audioTracks
      );

      // 2. End-to-end single-pass dual-audio MKV muxing through the real download worker.
      const store = getCatalogueStore();
      const zdfEntry = {
        channel: "ZDF",
        topic: "Spielfilm",
        title: "London Thriller",
        description: "Synthetic ZDF film",
        duration: 5400,
        size: mainBytes.length,
        broadcastAt: Math.floor(Date.parse("2025-12-01T20:15:00Z") / 1000),
        catalogueUpdatedAt: Math.floor(Date.parse("2025-12-02T00:00:00Z") / 1000),
        urlWebsite: zdfWebsite,
        urlVideo: mainUrl,
        urlVideoHd: mainUrl,
        urlVideoLow: "",
        urlSubtitle: subUrl,
        isNew: false,
      };
      await store.replaceAll([{ ...zdfEntry, id: catalogueEntryId(zdfEntry) }]);

      const persistedTrack = zdfFacts!.audioTracks![0];
      await saveStoredEnrichment(mainUrl, {
        sourceModule: "zdf",
        audioLanguage: "de",
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        subtitleTracks: [{ url: subUrl, language: "deu", format: "vtt" }],
        audioTracks: [{ ...persistedTrack, url: ovOkUrl }],
        status: "ok",
      });
      await saveStoredEnrichment(mainNoOvUrl, {
        sourceModule: "zdf",
        audioLanguage: "de",
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        audioTracks: [{ ...persistedTrack, url: ovOkUrl }],
        status: "ok",
      });
      await saveStoredEnrichment(main404OvUrl, {
        sourceModule: "zdf",
        audioLanguage: "de",
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        subtitleTracks: [{ url: subUrl, language: "deu", format: "vtt" }],
        audioTracks: [{ ...persistedTrack, url: ovMissingUrl }],
        status: "ok",
      });

      const deSpec = serializeJobSpec(
        createJobSpec({ url: mainUrl, transport: "mp4", audioLanguage: "de" })
      );

      // (a) download.includeOriginalAudio = false -> skip OV download completely.
      await prisma.config.createMany({
        data: [
          { key: "download.path", value: path.join(root, "complete") },
          { key: "download.convertToMkv", value: "true" },
          { key: "download.includeSubtitles", value: "true" },
          { key: "download.includeOriginalAudio", value: "false" },
          { key: "download.parallel.mp4", value: "1" },
        ],
      });
      clearSettingsCache();
      await prisma.download.create({
        data: {
          id: "o32-zdf-disabled",
          title: "ZDF.Film.NoOV.2025.1080p.WEB.h264-MED",
          url: mainNoOvUrl,
          category: "radarr",
          status: "queued",
          mediaExpectations: deSpec,
        },
      });
      await manager.startDownloadProcessing();
      const disabledDone = await prisma.download.findUniqueOrThrow({
        where: { id: "o32-zdf-disabled" },
      });
      expect(disabledDone.status).toBe("completed");
      expect(ovRequests).toHaveLength(0);
      expect(
        probeFile(disabledDone.filePath!).streams.filter((s) => s.codec_type === "audio")
      ).toHaveLength(1);

      // (b) + (c) download.includeOriginalAudio = true -> dual-audio MKV (deu default + eng non-default) & 404 fallback.
      await prisma.config.update({
        where: { key: "download.includeOriginalAudio" },
        data: { value: "true" },
      });
      clearSettingsCache();
      await prisma.download.createMany({
        data: [
          {
            id: "o32-zdf-dual-ok",
            title: "ZDF.Film.DualAudio.2025.1080p.WEB.h264-MED",
            url: mainUrl,
            category: "radarr",
            status: "queued",
            mediaExpectations: deSpec,
            createdAt: new Date(100),
          },
          {
            id: "o32-zdf-dual-404",
            title: "ZDF.Film.Fallback404.2025.1080p.WEB.h264-MED",
            url: main404OvUrl,
            category: "radarr",
            status: "queued",
            mediaExpectations: deSpec,
            createdAt: new Date(200),
          },
        ],
      });
      await manager.startDownloadProcessing();

      const dualDone = await prisma.download.findUniqueOrThrow({
        where: { id: "o32-zdf-dual-ok" },
      });
      expect(dualDone.status).toBe("completed");
      expect(dualDone.filePath?.endsWith(".mkv")).toBe(true);
      const dualProbe = probeFile(dualDone.filePath!);
      const videoStream = dualProbe.streams.find((s) => s.codec_type === "video");
      const audioStreams = dualProbe.streams.filter((s) => s.codec_type === "audio");
      const subStream = dualProbe.streams.find((s) => s.codec_type === "subtitle");
      expect(videoStream?.width).toBe(320);
      expect(videoStream?.height).toBe(180);
      expect(audioStreams).toHaveLength(2);
      expect(audioStreams[0].tags?.language).toBe("deu");
      expect(audioStreams[0].tags?.title).toBe("Deutsch");
      expect(audioStreams[0].disposition?.default).toBe(1);
      expect(audioStreams[1].tags?.language).toBe("eng");
      expect(audioStreams[1].tags?.title).toBe("Originalton (Englisch)");
      expect(audioStreams[1].disposition?.default).toBe(0);
      expect(subStream?.codec_name).toBe("subrip");
      expect(subStream?.tags?.language).toBe("deu");
      expect(dualProbe.tags.title).toBe("ZDF.Film.DualAudio.2025.1080p.WEB.h264-MED");
      expect(dualProbe.tags.date).toBe("2025-12-01");
      expect(dualProbe.tags.comment).toBe("Sender: ZDF");

      const fallbackDone = await prisma.download.findUniqueOrThrow({
        where: { id: "o32-zdf-dual-404" },
      });
      expect(fallbackDone.status).toBe("completed");
      const fallbackProbe = probeFile(fallbackDone.filePath!);
      expect(fallbackProbe.streams.filter((s) => s.codec_type === "audio")).toHaveLength(1);
      expect(fallbackProbe.streams.some((s) => s.codec_type === "subtitle")).toBe(true);
      expect([...ovRequests].sort()).toEqual([
        "/zdf_a3a4_808k_p11v17.mp4",
        "/zdf_a3a4_missing_808k_p11v17.mp4",
      ]);

      const tempEntries = await readdir(path.join(root, "incomplete")).catch(() => []);
      expect(tempEntries).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      await manager.shutdownDownloadProcessing();
      getDownloadWorkerState().shuttingDown = false;
      getDownloadWorkerState().drainRequested = false;
      await resetCatalogueStore();
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
      if (pg) {
        await prisma.download.deleteMany();
        await prisma.config.deleteMany();
        await prisma.sourceEnrichment.deleteMany();
        await prisma.$executeRawUnsafe('DELETE FROM "CatalogueItem"');
        await prisma.$executeRawUnsafe('DELETE FROM "CatalogueSyncState"');
      }
      await prisma.$disconnect();
      delete (globalThis as { prisma?: unknown }).prisma;
      vi.unstubAllEnvs();
      vi.resetModules();
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);

  it(`enforces 2-phase HLS SSRF guard, SRF redirect/URN resolution, and per-lane limits on ${provider}`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pingufunk-e34-hls-ssrf-"));
    const pg = provider === "postgresql" ? new URL(pgUrl!) : null;
    pg?.searchParams.set("schema", "p17_source_workers");
    vi.stubEnv("DATABASE_URL", pg?.href ?? `file:${path.join(root, "jobs.sqlite")}`);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    vi.stubEnv("DOWNLOAD_TEMP_PATH", path.join(root, "incomplete"));
    const { ffmpegPath, ffprobePath } = await resolveTestFfmpegTools(root);
    vi.stubEnv("PINGUFUNK_FFMPEG_PATH", ffmpegPath);
    vi.stubEnv("PINGUFUNK_FFPROBE_PATH", ffprobePath);
    vi.resetModules();
    delete (globalThis as { prisma?: unknown }).prisma;
    expect(
      spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
        env: process.env,
        encoding: "utf8",
        timeout: 30000,
      }).status
    ).toBe(0);

    const fixtureMp4 = path.join(root, "fixture-hls.mp4");
    expect(
      spawnSync(
        ffmpegPath,
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=size=160x90:rate=5",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:sample_rate=44100",
          "-t",
          "0.5",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-c:a",
          "aac",
          fixtureMp4,
        ],
        { encoding: "utf8", timeout: 20000 }
      ).status
    ).toBe(0);

    const ytdlpLog = path.join(root, "ytdlp-invocations.log");
    const ytdlpFixture = path.join(root, "yt-dlp-fixture");
    await writeFile(
      ytdlpFixture,
      `#!${process.execPath}
const fs = require('node:fs');
const output = process.argv[process.argv.indexOf('-o') + 1];
const targetUrl = process.argv[process.argv.length - 1];
fs.appendFileSync(${JSON.stringify(ytdlpLog)}, targetUrl + '\\n');
fs.copyFileSync(${JSON.stringify(fixtureMp4)}, output);
`,
      { mode: 0o700 }
    );

    const srfOkId = "11111111-2222-3333-4444-555555555555";
    const srfUrnOkId = "22222222-3333-4444-5555-666666666666";
    const srfPrivateId = "33333333-4444-5555-6666-777777777777";
    const srfMissingId = "44444444-5555-6666-7777-888888888888";

    const { setHostLookupImplementationForTests } = await import("../../src/lib/ip-safety");
    setHostLookupImplementationForTests(async (hostname: string) => {
      if (hostname === "www.srf.ch" || hostname === "cdn-srf.example") {
        return [{ address: "93.184.216.34", family: 4 }];
      }
      if (hostname === "rebind.example") {
        return [{ address: "127.0.0.1", family: 4 }];
      }
      if (hostname === "internal-resolved.example") {
        return [{ address: "10.0.0.5", family: 4 }];
      }
      return [{ address: "93.184.216.34", family: 4 }];
    });

    const fetchedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        fetchedUrls.push(url);
        if (url.includes(srfOkId) || url.includes(srfUrnOkId)) {
          const urn = url.includes(srfOkId)
            ? `urn:srf:video:${srfOkId}`
            : `urn:srf:video:${srfUrnOkId}`;
          return new Response(
            JSON.stringify({
              chapterUrn: urn,
              chapterList: [
                {
                  urn,
                  resourceList: [
                    {
                      url: "https://cdn-srf.example/srf/master.m3u8",
                      protocol: "HLS",
                      quality: "HD",
                    },
                  ],
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.includes(srfPrivateId)) {
          const urn = `urn:srf:video:${srfPrivateId}`;
          return new Response(
            JSON.stringify({
              chapterUrn: urn,
              chapterList: [
                {
                  urn,
                  resourceList: [
                    {
                      url: "https://internal-resolved.example/private.m3u8",
                      protocol: "HLS",
                      quality: "HD",
                    },
                  ],
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.includes(srfMissingId)) {
          return new Response("Not found", { status: 404 });
        }
        return new Response("Unexpected fetch", { status: 500 });
      })
    );

    const { prisma } = await import("../../src/lib/db");
    const manager = await import("../../src/server/download-manager");
    const { getDownloadWorkerState } = await import("../../src/server/download-worker-state");
    const { clearSettingsCache } = await import("../../src/lib/settings");
    const { mp4DownloadAdapter } = await import("../../src/transports/mp4");
    const { hlsDownloadAdapter } = await import("../../src/transports/hls");
    const { youtubeDownloadAdapter } = await import("../../src/transports/youtube");

    try {
      vi.stubEnv("PINGUFUNK_YTDLP_PATH", ytdlpFixture);
      await prisma.config.createMany({
        data: [
          { key: "download.path", value: root },
          { key: "download.convertToMkv", value: "true" },
          { key: "download.includeSubtitles", value: "false" },
          { key: "provider.srf.enabled", value: "true" },
          { key: "download.parallel.hls", value: "1" },
        ],
      });
      clearSettingsCache();

      // (a) SRF redirect URL & synthetic srgssr URN both resolve via srfSource.resolveStream + pass SSRF checks.
      // (b) HTTP(S) URL whose DNS rebinds to 127.0.0.1 is rejected in Phase 1 BEFORE resolveSourceStream (0 fetches).
      // (c) Private-IP resolved stream AND unresolved srgssr URN fail closed in Phase 2 (0 yt-dlp calls).
      await prisma.download.createMany({
        data: [
          {
            id: "e34-phase1-rebind",
            title: "Rebind.Blocked.HLS",
            category: "sonarr",
            url: "https://rebind.example/live.m3u8",
            createdAt: new Date(1),
          },
          {
            id: "e34-srf-redirect",
            title: "SRF.Redirect.Episode",
            category: "sonarr",
            url: `https://www.srf.ch/play/tv/redirect/detail/${srfOkId}#rundfunkarr-height=720`,
            createdAt: new Date(2),
          },
          {
            id: "e34-srf-urn",
            title: "SRF.Synthetic.URN.Episode",
            category: "sonarr",
            url: `srgssr:urn:srf:video:${srfUrnOkId}#rundfunkarr-height=1080`,
            createdAt: new Date(3),
          },
          {
            id: "e34-srf-private-resolved",
            title: "SRF.Private.Resolved",
            category: "sonarr",
            url: `srgssr:urn:srf:video:${srfPrivateId}`,
            createdAt: new Date(4),
          },
          {
            id: "e34-srf-unresolved-urn",
            title: "SRF.Unresolved.URN",
            category: "sonarr",
            url: `srgssr:urn:srf:video:${srfMissingId}`,
            createdAt: new Date(5),
          },
        ],
      });

      await manager.startDownloadProcessing();

      const rebindRow = await prisma.download.findUniqueOrThrow({
        where: { id: "e34-phase1-rebind" },
      });
      expect(rebindRow.status).toBe("failed");
      expect(rebindRow.error).toBe("Blocked download target");
      expect(fetchedUrls.some((u) => u.includes("rebind.example"))).toBe(false);

      const srfRedirectRow = await prisma.download.findUniqueOrThrow({
        where: { id: "e34-srf-redirect" },
      });
      expect(srfRedirectRow.status).toBe("completed");
      expect(srfRedirectRow.filePath?.endsWith(".mkv")).toBe(true);

      const srfUrnRow = await prisma.download.findUniqueOrThrow({ where: { id: "e34-srf-urn" } });
      expect(srfUrnRow.status).toBe("completed");
      expect(srfUrnRow.filePath?.endsWith(".mkv")).toBe(true);

      const privateResolvedRow = await prisma.download.findUniqueOrThrow({
        where: { id: "e34-srf-private-resolved" },
      });
      expect(privateResolvedRow.status).toBe("failed");
      expect(privateResolvedRow.error).toBe("Blocked download target");

      const unresolvedUrnRow = await prisma.download.findUniqueOrThrow({
        where: { id: "e34-srf-unresolved-urn" },
      });
      expect(unresolvedUrnRow.status).toBe("failed");
      expect(unresolvedUrnRow.error).toBe("Blocked download target");

      const invokedTargets = (await readFile(ytdlpLog, "utf8")).trim().split("\n");
      expect(invokedTargets.every((u) => u === "https://cdn-srf.example/srf/master.m3u8")).toBe(
        true
      );
      expect(invokedTargets.length).toBeGreaterThanOrEqual(2);

      // (d) All 3 transport lanes (mp4, hls, youtube) simultaneously enforce download.parallel.* limits.
      await prisma.config.upsert({
        where: { key: "download.parallel.mp4" },
        create: { key: "download.parallel.mp4", value: "2" },
        update: { value: "2" },
      });
      await prisma.config.upsert({
        where: { key: "download.parallel.hls" },
        create: { key: "download.parallel.hls", value: "2" },
        update: { value: "2" },
      });
      await prisma.config.upsert({
        where: { key: "download.parallel.youtube" },
        create: { key: "download.parallel.youtube", value: "2" },
        update: { value: "2" },
      });
      await prisma.config.update({
        where: { key: "download.convertToMkv" },
        data: { value: "false" },
      });
      clearSettingsCache();

      const activePerLane = { mp4: 0, hls: 0, youtube: 0 };
      const maxPerLane = { mp4: 0, hls: 0, youtube: 0 };
      let releaseLaneBarrier!: () => void;
      const laneBarrier = new Promise<void>((resolve) => {
        releaseLaneBarrier = resolve;
      });

      const makeLaneSpy = (
        lane: "mp4" | "hls" | "youtube",
        adapter: { transfer: typeof mp4DownloadAdapter.transfer }
      ) =>
        vi.spyOn(adapter, "transfer").mockImplementation(async (_source, context) => {
          activePerLane[lane] += 1;
          maxPerLane[lane] = Math.max(maxPerLane[lane], activePerLane[lane]);
          await laneBarrier;
          const file = path.join(context.stagingDirectory, `${context.filename}.webm`);
          await writeFile(file, `lane-${lane}`);
          activePerLane[lane] -= 1;
          return { path: file, extension: ".webm" };
        });

      const mp4Spy = makeLaneSpy("mp4", mp4DownloadAdapter);
      const hlsSpy = makeLaneSpy("hls", hlsDownloadAdapter);
      const ytSpy = makeLaneSpy("youtube", youtubeDownloadAdapter);
      const ytRef = syntheticYoutubeSource();
      const ytSpec = JSON.stringify(syntheticYoutubeExpectations());

      try {
        await prisma.download.createMany({
          data: [0, 1, 2].flatMap((i) => [
            {
              id: `e34-lane-mp4-${i}`,
              title: `Lane.MP4.${i}`,
              category: "sonarr",
              url: `https://synthetic.invalid/lane-${i}.mp4`,
              createdAt: new Date(100 + i),
            },
            {
              id: `e34-lane-hls-${i}`,
              title: `Lane.HLS.${i}`,
              category: "sonarr",
              url: `https://synthetic.invalid/lane-${i}.m3u8`,
              createdAt: new Date(200 + i),
            },
            {
              id: `e34-lane-yt-${i}`,
              title: `Lane.YT.${i}`,
              category: "radarr",
              url: youtubeWatchUrl(ytRef),
              mediaExpectations: ytSpec,
              createdAt: new Date(300 + i),
            },
          ]),
        });

        const laneRun = manager.startDownloadProcessing();
        await vi.waitFor(() => {
          expect(activePerLane).toEqual({ mp4: 2, hls: 2, youtube: 2 });
        });
        expect(manager.getWorkerRuntimeState().workerLimits).toEqual({
          mp4: 2,
          hls: 2,
          youtube: 2,
        });
        releaseLaneBarrier();
        await laneRun;
        expect(maxPerLane).toEqual({ mp4: 2, hls: 2, youtube: 2 });
      } finally {
        releaseLaneBarrier?.();
        mp4Spy.mockRestore();
        hlsSpy.mockRestore();
        ytSpy.mockRestore();
      }
    } finally {
      setHostLookupImplementationForTests(null);
      vi.unstubAllGlobals();
      await manager.shutdownDownloadProcessing();
      getDownloadWorkerState().shuttingDown = false;
      getDownloadWorkerState().drainRequested = false;
      if (pg) {
        await prisma.download.deleteMany();
        await prisma.config.deleteMany();
      }
      await prisma.$disconnect();
      delete (globalThis as { prisma?: unknown }).prisma;
      vi.unstubAllEnvs();
      vi.resetModules();
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);

  it(`executes bounded job auto-retry + Range resume on transient 503, 0 retries on permanent 404, and cross-restart manual retry handoff on ${provider} (R4.3)`, async () => {
    const http = await import("node:http");
    const { createHash } = await import("node:crypto");
    const root = await mkdtemp(path.join(tmpdir(), "pingufunk-r43-retry-"));
    const pg = provider === "postgresql" ? new URL(pgUrl!) : null;
    pg?.searchParams.set("schema", "p17_source_workers");
    vi.stubEnv("DATABASE_URL", pg?.href ?? `file:${path.join(root, "jobs.sqlite")}`);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    vi.stubEnv("DOWNLOAD_TEMP_PATH", path.join(root, "incomplete"));
    vi.stubEnv("PINGUFUNK_JOB_RETRY_BASE_MS", "25");
    vi.resetModules();
    expect(
      spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
        env: process.env,
        encoding: "utf8",
        timeout: 30000,
      }).status
    ).toBe(0);

    const { prisma } = await import("../../src/lib/db");
    const { clearSettingsCache } = await import("../../src/lib/settings");
    const { jobDirectoryName } = await import("../../src/lib/download-paths");
    const { getDownloadWorkerState } = await import("../../src/server/download-worker-state");
    const manager = await import("../../src/server/download-manager");
    const { retryDownload } = await import("../../src/downloads/history");

    // Valid minimal MP4 ftyp header + deterministic payload bytes (>16 KiB so partial flush is guaranteed).
    const payload = Buffer.alloc(32 * 1024, 0x22);
    Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]).copy(
      payload,
      0
    );
    for (let i = 12; i < payload.length; i++) payload[i] = (i * 7) % 251;
    const expectedSha = createHash("sha256").update(payload).digest("hex");

    let transient503Calls = 0;
    let perm404Calls = 0;
    const restartRanges: Array<string | undefined> = [];

    const server = http.createServer((req, res) => {
      if (req.url === "/transient-503.mp4") {
        transient503Calls++;
        if (transient503Calls <= 4) {
          // Exhaust all in-transfer retries on Attempt 1 (1 initial + 3 CDN retries = 4 hits) so job-level auto-retry runs!
          res.writeHead(503);
          res.end("Transient upstream failure");
          return;
        }
        res.writeHead(200, {
          "Content-Length": String(payload.length),
          ETag: '"r43-503-v1"',
        });
        res.end(payload);
        return;
      }
      if (req.url === "/missing-404.mp4") {
        perm404Calls++;
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      if (req.url === "/restart-resume.mp4") {
        restartRanges.push(req.headers.range);
        const match = /^bytes=(\d+)-$/.exec(req.headers.range ?? "");
        if (match && req.headers["if-range"] === '"r43-restart-v1"') {
          const start = Number(match[1]);
          const tail = payload.subarray(start);
          res.writeHead(206, {
            "Content-Length": String(tail.length),
            "Content-Range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
            ETag: '"r43-restart-v1"',
          });
          res.end(tail);
          return;
        }
        res.writeHead(200, {
          "Content-Length": String(payload.length),
          ETag: '"r43-restart-v1"',
        });
        res.end(payload);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      await prisma.download.deleteMany();
      await prisma.config.deleteMany();
      clearSettingsCache();
      const state = getDownloadWorkerState();
      state.shuttingDown = false;
      state.drainRequested = false;
      state.queuePaused = false;
      state.queuePausedHydrated = true;

      await prisma.config.createMany({
        data: [
          { key: "download.path", value: root },
          { key: "download.convertToMkv", value: "false" },
          { key: "download.includeSubtitles", value: "false" },
          { key: "download.autoRetryMaxAttempts", value: "2" },
          { key: "download.resumeAcrossRestarts", value: "true" },
        ],
      });

      await prisma.download.createMany({
        data: [
          {
            id: "r43-auto-retry-503",
            title: "Transient.Retry.S01E01",
            category: "sonarr",
            url: `${baseUrl}/transient-503.mp4`,
          },
          {
            id: "r43-permanent-404",
            title: "Missing.Permanent.S01E02",
            category: "sonarr",
            url: `${baseUrl}/missing-404.mp4`,
          },
        ],
      });

      await manager.startDownloadProcessing();

      // Wait for the scheduled backoff retry timer (25ms) to wake up and complete the transient 503 job.
      await vi.waitFor(
        async () => {
          const retryRow = await prisma.download.findUniqueOrThrow({
            where: { id: "r43-auto-retry-503" },
          });
          expect(retryRow.status).toBe("completed");
        },
        { timeout: 25_000, interval: 100 }
      );

      const retriedRow = await prisma.download.findUniqueOrThrow({
        where: { id: "r43-auto-retry-503" },
      });
      expect(retriedRow.retryCount).toBe(1);
      expect(retriedRow.nextRetryAt).toBeNull();
      const retriedBytes = await readFile(retriedRow.filePath!);
      expect(createHash("sha256").update(retriedBytes).digest("hex")).toBe(expectedSha);

      // Permanent 404 performs 0 auto-retries and only hits the server once.
      const permRow = await prisma.download.findUniqueOrThrow({
        where: { id: "r43-permanent-404" },
      });
      expect(permRow.status).toBe("failed");
      expect(permRow.retryCount).toBe(0);
      expect(perm404Calls).toBe(1);

      // Cross-restart manual retry handoff: simulate a job interrupted mid-transfer with partial + .resume.json.
      await prisma.download.create({
        data: {
          id: "r43-restart-old",
          title: "Restart.Resume.S01E03",
          category: "sonarr",
          status: "failed",
          error: "Interrupted by server restart; retry this job",
          url: `${baseUrl}/restart-resume.mp4`,
        },
      });
      const oldTempDir = path.join(
        root,
        "incomplete",
        jobDirectoryName("Restart.Resume.S01E03", "r43-restart-old")
      );
      await mkdir(oldTempDir, { recursive: true });
      const partialPath = path.join(oldTempDir, "Restart.Resume.S01E03.mp4");
      await writeFile(partialPath, payload.subarray(0, 12_000));
      await writeFile(
        `${partialPath}.resume.json`,
        JSON.stringify({
          etag: '"r43-restart-v1"',
          lastModified: null,
          totalLength: payload.length,
        })
      );

      const retried = await retryDownload("r43-restart-old");
      expect(retried).not.toBeNull();
      await vi.waitFor(
        async () => {
          const done = await prisma.download.findUniqueOrThrow({ where: { id: retried!.id } });
          expect(done.status).toBe("completed");
        },
        { timeout: 15_000, interval: 50 }
      );
      const resumedRow = await prisma.download.findUniqueOrThrow({ where: { id: retried!.id } });
      expect(restartRanges).toEqual(["bytes=12000-"]);
      const resumedBytes = await readFile(resumedRow.filePath!);
      expect(createHash("sha256").update(resumedBytes).digest("hex")).toBe(expectedSha);
    } finally {
      server.closeAllConnections();
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      await manager.shutdownDownloadProcessing();
      getDownloadWorkerState().shuttingDown = false;
      getDownloadWorkerState().drainRequested = false;
      if (pg) {
        await prisma.download.deleteMany();
        await prisma.config.deleteMany();
      }
      await prisma.$disconnect();
      delete (globalThis as { prisma?: unknown }).prisma;
      vi.unstubAllEnvs();
      vi.resetModules();
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);
}
