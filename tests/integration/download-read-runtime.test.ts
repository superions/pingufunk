import { afterEach, expect, it, vi } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { parseDownloadRead } from "@/lib/download-read";
import { selectedTestBackends } from "./backend-selection";

const backends = selectedTestBackends();
const pgUrl = process.env.PINGUFUNK_TEST_DATABASE_URL;
if (backends.includes("postgresql")) {
  if (process.env.PINGUFUNK_REQUIRE_PG_TESTS !== "1") {
    throw new Error("PostgreSQL integration project requires PINGUFUNK_REQUIRE_PG_TESTS=1");
  }
  const target = new URL(pgUrl ?? "");
  if (
    !["postgres:", "postgresql:"].includes(target.protocol) ||
    !["localhost", "127.0.0.1"].includes(target.hostname) ||
    target.pathname !== "/pingufunk_qa"
  )
    throw new Error("Disposable loopback PostgreSQL required");
}
let directory: string | undefined;
let disconnect: (() => Promise<void>) | undefined;
afterEach(async () => {
  await disconnect?.();
  disconnect = undefined;
  delete (globalThis as { prisma?: unknown }).prisma;
  vi.unstubAllEnvs();
  vi.resetModules();
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

for (const provider of backends) {
  it(`reads bounded stable pages, native all-queue and old IDs on real ${provider}`, async () => {
    directory = mkdtempSync(path.join(tmpdir(), "pingufunk-p15-reads-"));
    let url = `file:${path.join(directory, "database.sqlite")}`;
    if (provider === "postgresql") {
      const target = new URL(pgUrl!);
      target.searchParams.set("schema", "p15_reads");
      url = target.href;
    }
    vi.stubEnv("DATABASE_URL", url);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    expect(
      spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
        env: process.env,
        encoding: "utf8",
        timeout: 30000,
      }).status
    ).toBe(0);
    vi.resetModules();
    const { prisma } = await import("@/lib/db");
    disconnect = () => prisma.$disconnect();
    const prefix = `qa-${randomUUID()}`;
    const time = new Date("2026-10-08T01:00:00Z");
    const ids = Array.from({ length: 1050 }, (_, i) => `${prefix}-${String(i).padStart(5, "0")}`);
    try {
      await prisma.config.upsert({
        where: { key: "download.path" },
        create: { key: "download.path", value: "/synthetic" },
        update: { value: "/synthetic" },
      });
      for (let start = 0; start < ids.length; start += 100)
        await prisma.download.createMany({
          data: ids.slice(start, start + 100).map((id, index) => ({
            id,
            title: `Synthetic Episode ${String(start + index).padStart(5, "0")}`,
            url: "https://example.invalid/never-download",
            category: (start + index) % 2 ? "radarr" : "sonarr/legacy-folder",
            status: (start + index) % 10 === 0 ? "failed" : "completed",
            createdAt: time,
            completedAt: time,
            size: BigInt(1000),
            filePath: `/synthetic/${(start + index) % 2 ? "radarr" : "sonarr/legacy-folder"}/file.mkv`,
          })),
        });
      await prisma.download.createMany({
        data: Array.from({ length: 60 }, (_, i) => ({
          id: `${prefix}-queue-${i}`,
          title: "Synthetic active",
          url: "https://example.invalid/never-download",
          category: "sonarr",
          status: "queued",
          createdAt: time,
        })),
      });
      const { getHistory, getQueue } = await import("@/downloads/download");
      const { GET } = await import("@/app/api/download/route");
      const options = (text: string) => parseDownloadRead(new URLSearchParams(text), "history");
      const page = await getHistory(options("start=50&limit=50"));
      expect(page).toMatchObject({
        start: 50,
        limit: 50,
        noofslots: 1050,
        noofslots_total: 1050,
      });
      expect(page.slots.map((item) => item.nzo_id)).toEqual(ids.slice(50, 100));
      expect((await getHistory(options("start=50&limit=50"))).slots).toEqual(page.slots);
      expect((await getHistory(options("category=sonarr&limit=50&failed_only=1"))).noofslots).toBe(
        105
      );
      expect(
        (await getHistory(options("search=episode 01049&limit=50"))).slots.map(
          (item) => item.nzo_id
        )
      ).toEqual([ids[1049]]);
      const old = await GET(
        new NextRequest(`http://localhost/api/download?mode=history&nzo_ids=${ids[1049]}&limit=50`)
      );
      expect(old.status).toBe(200);
      expect((await old.json()).history.slots).toEqual([
        expect.objectContaining({
          nzo_id: ids[1049],
          status: "Completed",
          bytes: 1000,
          storage: "/synthetic/radarr",
        }),
      ]);
      const all = await getHistory();
      expect(all.slots).toHaveLength(1050);
      expect(
        (await getQueue(parseDownloadRead(new URLSearchParams("limit=0&category=sonarr"), "queue")))
          .slots
      ).toHaveLength(60);
      const compact = await getQueue(parseDownloadRead(new URLSearchParams("limit=50"), "queue"));
      expect(compact.slots).toHaveLength(50);
      expect(compact.noofslots_total).toBe(60);
      // A new completion changes later snapshots, not the older response's
      // count/window. All old IDs remain stored and individually reachable.
      const completion = prisma.download.update({
        where: { id: `${prefix}-queue-0` },
        data: { status: "completed", completedAt: new Date(time.getTime() + 1000) },
      });
      const concurrentPage = getHistory(options("start=50&limit=50"));
      const [, concurrent] = await Promise.all([completion, concurrentPage]);
      expect([1050, 1051]).toContain(concurrent.noofslots);
      expect(concurrent.slots.map((item) => item.nzo_id)).toEqual(
        concurrent.noofslots === 1051 ? ids.slice(49, 99) : ids.slice(50, 100)
      );
      expect((await getHistory(options("limit=50"))).slots[0].nzo_id).toBe(`${prefix}-queue-0`);
      expect((await getHistory(options(`nzo_ids=${ids[1049]}&limit=50`))).slots[0].nzo_id).toBe(
        ids[1049]
      );
      expect(await prisma.download.count()).toBe(1110);
      const bytesAll = Buffer.byteLength(JSON.stringify(all));
      const bytesPage = Buffer.byteLength(JSON.stringify(page));
      expect(bytesPage).toBeLessThan(bytesAll / 15);
      console.info(
        `[P15 read fixture ${provider}] 1050 -> ${page.slots.length} rows; response ${bytesAll} -> ${bytesPage} bytes; no retention changes`
      );
      for (const query of ["limit=10001", "start=-1", "nzo_ids=../job"])
        expect(
          (await GET(new NextRequest(`http://localhost/api/download?mode=history&${query}`))).status
        ).toBe(400);
      expect(await prisma.download.count()).toBe(1110);
    } finally {
      await prisma.download.deleteMany({ where: { id: { startsWith: prefix } } });
    }
  }, 30000);

  it(`serves UI /api/downloads even with PINGUFUNK_API_KEY while /api/download stays 401 on real ${provider}`, async () => {
    directory = mkdtempSync(path.join(tmpdir(), "pingufunk-e31-ui-downloads-"));
    let url = `file:${path.join(directory, "database.sqlite")}`;
    if (provider === "postgresql") {
      const target = new URL(pgUrl!);
      target.searchParams.set("schema", "p15_reads");
      url = target.href;
    }
    vi.stubEnv("DATABASE_URL", url);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    vi.stubEnv("PINGUFUNK_API_KEY", "test-secret-arr-key");
    expect(
      spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
        env: process.env,
        encoding: "utf8",
        timeout: 30000,
      }).status
    ).toBe(0);
    vi.resetModules();
    const { prisma } = await import("@/lib/db");
    disconnect = () => prisma.$disconnect();
    const prefix = `e31-${randomUUID()}`;
    const jobId = `${prefix}-job-1`;
    try {
      await prisma.config.upsert({
        where: { key: "download.path" },
        create: { key: "download.path", value: directory },
        update: { value: directory },
      });
      await prisma.download.create({
        data: {
          id: jobId,
          title: "Synthetic Queue Item",
          url: "https://example.invalid/never-download.mp4",
          category: "sonarr",
          status: "queued",
          priority: 0,
        },
      });

      const sabRoute = await import("@/app/api/download/route");
      const uiRoute = await import("@/app/api/downloads/route");

      // External SAB endpoint strictly rejects unauthenticated requests when PINGUFUNK_API_KEY is set.
      const sabUnauth = await sabRoute.GET(
        new NextRequest("http://localhost/api/download?mode=queue")
      );
      expect(sabUnauth.status).toBe(401);

      // Internal UI endpoint works without PINGUFUNK_API_KEY.
      const uiGet = await uiRoute.GET(new NextRequest("http://localhost/api/downloads"));
      expect(uiGet.status).toBe(200);
      const initial = await uiGet.json();
      expect(initial.writesEnabled).toBe(true);
      expect(initial.categories).toContain("sonarr");
      expect(initial.queue.slots).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            nzo_id: jobId,
            status: "Queued",
            priority: "Normal",
            cat: "sonarr",
          }),
        ])
      );

      // Global pause -> per-item priority & category -> item pause/resume -> delete.
      const pauseAll = await uiRoute.POST(
        new NextRequest("http://localhost/api/downloads", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "pause", ids: "all" }),
        })
      );
      expect(pauseAll.status).toBe(200);
      const afterPauseAll = await (
        await uiRoute.GET(new NextRequest("http://localhost/api/downloads"))
      ).json();
      expect(afterPauseAll.queue.paused).toBe(true);

      const changePriority = await uiRoute.POST(
        new NextRequest("http://localhost/api/downloads", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "priority", ids: [jobId], priority: 2 }),
        })
      );
      expect(changePriority.status).toBe(200);

      const changeCat = await uiRoute.POST(
        new NextRequest("http://localhost/api/downloads", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "change_cat", ids: [jobId], category: "radarr" }),
        })
      );
      expect(changeCat.status).toBe(200);

      const afterUpdates = await (
        await uiRoute.GET(new NextRequest("http://localhost/api/downloads"))
      ).json();
      expect(afterUpdates.queue.slots).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ nzo_id: jobId, priority: "Force", cat: "radarr" }),
        ])
      );

      // Maintenance mode returns 503 for mutations.
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
      const maintenanceRes = await uiRoute.POST(
        new NextRequest("http://localhost/api/downloads", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "resume", ids: "all" }),
        })
      );
      expect(maintenanceRes.status).toBe(503);
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");

      // Resume global & delete queue item cleanly.
      const delRes = await uiRoute.POST(
        new NextRequest("http://localhost/api/downloads", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "delete", target: "queue", ids: [jobId], delFiles: true }),
        })
      );
      expect(delRes.status).toBe(200);
      expect(await prisma.download.findUnique({ where: { id: jobId } })).toBeNull();
    } finally {
      await prisma.config.deleteMany({ where: { key: "internal.queue.paused" } });
      await prisma.download.deleteMany({ where: { id: { startsWith: prefix } } });
    }
  }, 30000);

  it(`handles bulk history clear and retry_failed with isolation, CSRF, and maintenance guards on real ${provider}`, async () => {
    directory = mkdtempSync(path.join(tmpdir(), "pingufunk-f24-bulk-history-"));
    let url = `file:${path.join(directory, "database.sqlite")}`;
    if (provider === "postgresql") {
      const target = new URL(pgUrl!);
      target.searchParams.set("schema", "p15_reads");
      url = target.href;
    }
    vi.stubEnv("DATABASE_URL", url);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    expect(
      spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
        env: process.env,
        encoding: "utf8",
        timeout: 30000,
      }).status
    ).toBe(0);
    vi.resetModules();
    const { prisma } = await import("@/lib/db");
    disconnect = () => prisma.$disconnect();
    const prefix = `f24-${randomUUID()}`;
    const completedId1 = `${prefix}-completed-1`;
    const completedId2 = `${prefix}-completed-2`;
    const completedSharedId = `${prefix}-completed-shared`;
    const failedOkId = `${prefix}-failed-ok`;
    const failedCorruptId = `${prefix}-failed-corrupt`;
    const activeQueuedId = `${prefix}-queued-1`;
    const retriedIds: string[] = [];

    const completedTitle1 = "Show.S01E01.1080p.WEB.h264-MED";
    const completedTitle2 = "Show.S01E02.1080p.WEB.h264-MED";
    const sharedTitle = "Shared.S01E03.1080p.WEB.h264-MED";

    const { jobDirectoryName, safeReleaseName } = await import("@/lib/download-paths");
    const completedDir1 = path.join(
      directory,
      "sonarr",
      jobDirectoryName(completedTitle1, completedId1)
    );
    const completedFile1 = path.join(completedDir1, `${safeReleaseName(completedTitle1)}.mkv`);
    const completedDir2 = path.join(
      directory,
      "sonarr",
      jobDirectoryName(completedTitle2, completedId2)
    );
    const completedFile2 = path.join(completedDir2, `${safeReleaseName(completedTitle2)}.mkv`);
    const sharedDir = path.join(
      directory,
      "sonarr",
      jobDirectoryName(sharedTitle, completedSharedId)
    );
    const sharedFile = path.join(sharedDir, `${safeReleaseName(sharedTitle)}.mkv`);
    mkdirSync(completedDir1, { recursive: true });
    mkdirSync(completedDir2, { recursive: true });
    mkdirSync(sharedDir, { recursive: true });
    writeFileSync(completedFile1, "synthetic-video-1");
    writeFileSync(completedFile2, "synthetic-video-2");
    writeFileSync(sharedFile, "synthetic-shared-video");

    try {
      await prisma.config.upsert({
        where: { key: "download.path" },
        create: { key: "download.path", value: directory },
        update: { value: directory },
      });

      const now = new Date("2026-10-08T12:00:00Z");
      await prisma.download.createMany({
        data: [
          {
            id: completedId1,
            title: completedTitle1,
            url: "https://example.invalid/ep1.mp4",
            category: "sonarr",
            status: "completed",
            completedAt: now,
            filePath: completedFile1,
          },
          {
            id: completedId2,
            title: completedTitle2,
            url: "https://example.invalid/ep2.mp4",
            category: "sonarr",
            status: "completed",
            completedAt: now,
            filePath: completedFile2,
          },
          {
            id: completedSharedId,
            title: sharedTitle,
            url: "https://example.invalid/ep3.mp4",
            category: "sonarr",
            status: "completed",
            completedAt: now,
            filePath: sharedFile,
          },
          {
            id: failedOkId,
            title: "Show.S01E04.1080p.WEB.h264-MED",
            url: "https://example.invalid/ep4.mp4",
            category: "sonarr",
            status: "failed",
            completedAt: now,
            error: "Transient timeout",
            filePath: sharedFile,
          },
          {
            id: failedCorruptId,
            title: "Show.S01E05.1080p.WEB.h264-MED",
            url: "https://example.invalid/ep5.mp4",
            category: "sonarr",
            status: "failed",
            completedAt: now,
            error: "Corrupt legacy spec",
            mediaExpectations: "{not-valid-json",
          },
          {
            id: activeQueuedId,
            title: "Show.S01E06.1080p.WEB.h264-MED",
            url: "https://example.invalid/ep6.mp4",
            category: "sonarr",
            status: "queued",
          },
        ],
      });

      const uiRoute = await import("@/app/api/downloads/route");

      // (b) target: "queue" must reject bulk status filters with 400.
      const invalidQueueBulk = await uiRoute.POST(
        new NextRequest("http://localhost/api/downloads", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "delete", target: "queue", ids: "completed" }),
        })
      );
      expect(invalidQueueBulk.status).toBe(400);

      // Explicit history ID list still returns 404 when no rows match.
      const missingExplicit = await uiRoute.POST(
        new NextRequest("http://localhost/api/downloads", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "delete", target: "history", ids: ["nonexistent-id"] }),
        })
      );
      expect(missingExplicit.status).toBe(404);

      // (e) Cross-origin requests return 403.
      const csrfBlocked = await uiRoute.POST(
        new NextRequest("http://localhost/api/downloads", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://evil.example",
          },
          body: JSON.stringify({ action: "delete", target: "history", ids: "completed" }),
        })
      );
      expect(csrfBlocked.status).toBe(403);

      // (e) Maintenance mode returns 503 for both bulk actions.
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
      const maintDelete = await uiRoute.POST(
        new NextRequest("http://localhost/api/downloads", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "delete", target: "history", ids: "completed" }),
        })
      );
      expect(maintDelete.status).toBe(503);
      const maintRetry = await uiRoute.POST(
        new NextRequest("http://localhost/api/downloads", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "retry_failed" }),
        })
      );
      expect(maintRetry.status).toBe(503);
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");

      // Shared-file protection during bulk delete with delFiles: true:
      // completedId1 & completedId2 are deleted (with their files), while completedSharedId
      // is skipped because failedOkId also references sharedFile.
      const clearWithFiles = await uiRoute.POST(
        new NextRequest("http://localhost/api/downloads", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "delete",
            target: "history",
            ids: "completed",
            delFiles: true,
          }),
        })
      );
      expect(clearWithFiles.status).toBe(200);
      expect(await clearWithFiles.json()).toEqual({ status: true, deleted: 2, skipped: 1 });
      expect(existsSync(completedFile1)).toBe(false);
      expect(existsSync(completedFile2)).toBe(false);
      expect(existsSync(sharedFile)).toBe(true);
      expect(await prisma.download.findUnique({ where: { id: completedSharedId } })).not.toBeNull();
      expect(await prisma.download.findUnique({ where: { id: failedOkId } })).not.toBeNull();
      expect(await prisma.download.findUnique({ where: { id: failedCorruptId } })).not.toBeNull();
      expect(await prisma.download.findUnique({ where: { id: activeQueuedId } })).not.toBeNull();

      // (a) & (c) Bulk clear completed with delFiles: false (default) removes the remaining
      // completed row while keeping sharedFile on disk, and keeps failed + active queue untouched.
      const clearKeepFiles = await uiRoute.POST(
        new NextRequest("http://localhost/api/downloads", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "delete", target: "history", ids: "completed" }),
        })
      );
      expect(clearKeepFiles.status).toBe(200);
      expect(await clearKeepFiles.json()).toEqual({ status: true, deleted: 1, skipped: 0 });
      expect(existsSync(sharedFile)).toBe(true);
      expect(await prisma.download.findUnique({ where: { id: completedSharedId } })).toBeNull();
      expect(await prisma.download.findUnique({ where: { id: failedOkId } })).not.toBeNull();
      expect(await prisma.download.findUnique({ where: { id: activeQueuedId } })).not.toBeNull();

      // Idempotent 200 when bulk status filter matches 0 rows.
      const clearEmpty = await uiRoute.POST(
        new NextRequest("http://localhost/api/downloads", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "delete", target: "history", ids: "completed" }),
        })
      );
      expect(clearEmpty.status).toBe(200);
      expect(await clearEmpty.json()).toEqual({ status: true, deleted: 0, skipped: 0 });

      // (d) retry_failed re-queues valid failed job and isolates the corrupt legacy row.
      const retryBulk = await uiRoute.POST(
        new NextRequest("http://localhost/api/downloads", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "retry_failed" }),
        })
      );
      expect(retryBulk.status).toBe(200);
      const retryBody = (await retryBulk.json()) as {
        status: boolean;
        retried: number;
        skipped: number;
        nzo_ids: string[];
      };
      expect(retryBody.status).toBe(true);
      expect(retryBody.retried).toBe(1);
      expect(retryBody.skipped).toBe(1);
      expect(retryBody.nzo_ids).toHaveLength(1);
      retriedIds.push(...retryBody.nzo_ids);

      expect(await prisma.download.findUnique({ where: { id: failedOkId } })).toBeNull();
      const retriedRow = await prisma.download.findUnique({ where: { id: retryBody.nzo_ids[0] } });
      expect(retriedRow).toMatchObject({
        title: "Show.S01E04.1080p.WEB.h264-MED",
        status: "queued",
        category: "sonarr",
      });
      // Corrupt row remains untouched in failed history.
      expect(await prisma.download.findUnique({ where: { id: failedCorruptId } })).not.toBeNull();
    } finally {
      await prisma.download.deleteMany({
        where: {
          OR: [{ id: { startsWith: prefix } }, { id: { in: retriedIds } }],
        },
      });
    }
  }, 30000);

  it(`cleans up sidecar .srt files safely and prunes history rows without touching disk or queue on real ${provider}`, async () => {
    directory = mkdtempSync(path.join(tmpdir(), "pingufunk-f31-hygiene-"));
    let url = `file:${path.join(directory, "database.sqlite")}`;
    if (provider === "postgresql") {
      const target = new URL(pgUrl!);
      target.searchParams.set("schema", "p15_reads");
      url = target.href;
    }
    vi.stubEnv("DATABASE_URL", url);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    expect(
      spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
        env: process.env,
        encoding: "utf8",
        timeout: 30000,
      }).status
    ).toBe(0);
    vi.resetModules();
    const { prisma } = await import("@/lib/db");
    disconnect = () => prisma.$disconnect();

    const { clearSettingsCache } = await import("@/lib/settings");
    const { jobDirectoryName, safeReleaseName } = await import("@/lib/download-paths");
    const { deleteHistoryItem } = await import("@/downloads/download");
    const { pruneDownloadHistory } = await import("@/server/history-retention");

    const prefix = `f31-${randomUUID()}`;
    const cleanId = `${prefix}-sidecar-clean`;
    const guardedId = `${prefix}-sidecar-guarded`;
    const cleanTitle = "Sidecar.S01E01.1080p.WEB.h264-MED";
    const guardedTitle = "Guarded.S01E02.1080p.WEB.h264-MED";
    const retentionFileTitle = "RetainedOnDisk.S01E03.1080p.WEB.h264-MED";

    const cleanDir = path.join(directory, "sonarr", jobDirectoryName(cleanTitle, cleanId));
    const cleanBase = safeReleaseName(cleanTitle);
    const cleanVideo = path.join(cleanDir, `${cleanBase}.mp4`);
    const cleanSrtDe = path.join(cleanDir, `${cleanBase}.deu.srt`);
    const cleanSrtSdh = path.join(cleanDir, `${cleanBase}.deu.sdh.srt`);
    mkdirSync(cleanDir, { recursive: true });
    writeFileSync(cleanVideo, "video-bytes");
    writeFileSync(cleanSrtDe, "1\n00:00:01,000 --> 00:00:02,000\nHallo\n");
    writeFileSync(cleanSrtSdh, "1\n00:00:01,000 --> 00:00:02,000\n[Musik]\n");

    const outsideSecret = path.join(directory, "outside-secret.txt");
    writeFileSync(outsideSecret, "do-not-delete");
    const guardedDir = path.join(directory, "sonarr", jobDirectoryName(guardedTitle, guardedId));
    const guardedBase = safeReleaseName(guardedTitle);
    const guardedVideo = path.join(guardedDir, `${guardedBase}.mp4`);
    const guardedSymlinkSrt = path.join(guardedDir, `${guardedBase}.deu.srt`);
    const guardedForeign = path.join(guardedDir, "foreign-notes.txt");
    mkdirSync(guardedDir, { recursive: true });
    writeFileSync(guardedVideo, "video-bytes");
    symlinkSync(outsideSecret, guardedSymlinkSrt);
    writeFileSync(guardedForeign, "keep-foreign");

    const oldCompletedId1 = `${prefix}-old-comp-1`;
    const oldCompletedId2 = `${prefix}-old-comp-2`;
    const oldFailedId = `${prefix}-old-fail`;
    const recentId1 = `${prefix}-recent-1`;
    const recentId2 = `${prefix}-recent-2`;
    const recentId3 = `${prefix}-recent-3`;
    const oldQueuedId = `${prefix}-old-queued`;

    const retainedFileDir = path.join(
      directory,
      "sonarr",
      jobDirectoryName(retentionFileTitle, oldCompletedId1)
    );
    const retainedFile = path.join(retainedFileDir, `${safeReleaseName(retentionFileTitle)}.mkv`);
    mkdirSync(retainedFileDir, { recursive: true });
    writeFileSync(retainedFile, "must-remain-on-disk-after-db-prune");

    try {
      await prisma.config.upsert({
        where: { key: "download.path" },
        create: { key: "download.path", value: directory },
        update: { value: directory },
      });

      const now = Date.now();
      const daysAgo = (d: number) => new Date(now - d * 86_400_000);

      await prisma.download.createMany({
        data: [
          {
            id: cleanId,
            title: cleanTitle,
            url: "https://example.invalid/clean.mp4",
            category: "sonarr",
            status: "completed",
            completedAt: daysAgo(1),
            filePath: cleanVideo,
          },
          {
            id: guardedId,
            title: guardedTitle,
            url: "https://example.invalid/guarded.mp4",
            category: "sonarr",
            status: "completed",
            completedAt: daysAgo(1),
            filePath: guardedVideo,
          },
        ],
      });

      // (a) Sidecar .srt cleanup removes MP4 + matching .srt sidecars + empty job dir.
      expect(await deleteHistoryItem(cleanId, true)).toBe(true);
      expect(existsSync(cleanVideo)).toBe(false);
      expect(existsSync(cleanSrtDe)).toBe(false);
      expect(existsSync(cleanSrtSdh)).toBe(false);
      expect(existsSync(cleanDir)).toBe(false);

      // Symlink sidecar and foreign files must NEVER be deleted.
      expect(await deleteHistoryItem(guardedId, true)).toBe(true);
      expect(existsSync(guardedVideo)).toBe(false);
      expect(lstatSync(guardedSymlinkSrt).isSymbolicLink()).toBe(true);
      expect(existsSync(outsideSecret)).toBe(true);
      expect(existsSync(guardedForeign)).toBe(true);
      expect(existsSync(guardedDir)).toBe(true);

      // Sidecar .srt and empty job dir are still cleaned when Sonarr/Radarr already moved the primary video.
      const movedId = `${prefix}-sidecar-moved`;
      const movedTitle = "Imported.By.Arr.S01E03.1080p.WEB.h264-MED";
      const movedBase = safeReleaseName(movedTitle);
      const movedDir = path.join(directory, "sonarr", jobDirectoryName(movedTitle, movedId));
      const movedVideo = path.join(movedDir, `${movedBase}.mp4`);
      const movedSrt = path.join(movedDir, `${movedBase}.deu.srt`);
      mkdirSync(movedDir, { recursive: true });
      writeFileSync(movedSrt, "1\n00:00:01,000 --> 00:00:02,000\nRest-UT\n");
      await prisma.download.create({
        data: {
          id: movedId,
          title: movedTitle,
          url: "https://example.invalid/moved.mp4",
          category: "sonarr",
          status: "completed",
          completedAt: daysAgo(1),
          filePath: movedVideo,
        },
      });
      expect(await deleteHistoryItem(movedId, true)).toBe(true);
      expect(existsSync(movedSrt)).toBe(false);
      expect(existsSync(movedDir)).toBe(false);

      // Failed history row (filePath: null) removes temp staging files when delFiles=true, preserves when delFiles=false.
      const failedDelId = `${prefix}-failed-temp-del`;
      const failedKeepId = `${prefix}-failed-temp-keep`;
      const failedTitle = "FailedTemp.S01E04.1080p.WEB.h264-MED";
      const tempRoot = path.join(directory, "incomplete");
      const failedDelTempDir = path.join(tempRoot, jobDirectoryName(failedTitle, failedDelId));
      const failedDelPart = path.join(failedDelTempDir, "partial.mp4");
      const failedKeepTempDir = path.join(tempRoot, jobDirectoryName(failedTitle, failedKeepId));
      const failedKeepPart = path.join(failedKeepTempDir, "partial.mp4");
      mkdirSync(failedDelTempDir, { recursive: true });
      mkdirSync(failedKeepTempDir, { recursive: true });
      writeFileSync(failedDelPart, "leftover-bytes");
      writeFileSync(failedKeepPart, "keep-leftover-bytes");
      await prisma.download.createMany({
        data: [
          {
            id: failedDelId,
            title: failedTitle,
            url: "https://example.invalid/failed-del.mp4",
            category: "sonarr",
            status: "failed",
            completedAt: daysAgo(1),
            filePath: null,
          },
          {
            id: failedKeepId,
            title: failedTitle,
            url: "https://example.invalid/failed-keep.mp4",
            category: "sonarr",
            status: "failed",
            completedAt: daysAgo(1),
            filePath: null,
          },
        ],
      });
      expect(await deleteHistoryItem(failedDelId, true)).toBe(true);
      expect(existsSync(failedDelPart)).toBe(false);
      expect(existsSync(failedDelTempDir)).toBe(false);
      expect(await deleteHistoryItem(failedKeepId, false)).toBe(true);
      expect(existsSync(failedKeepPart)).toBe(true);

      // (b) DB-only history retention: respects RetentionDays + MaxEntries, never touches queue/disk.
      await prisma.download.createMany({
        data: [
          {
            id: oldCompletedId1,
            title: retentionFileTitle,
            url: "https://example.invalid/old1.mp4",
            category: "sonarr",
            status: "completed",
            createdAt: daysAgo(25),
            completedAt: daysAgo(20),
            filePath: retainedFile,
          },
          {
            id: oldCompletedId2,
            title: "Old.S01E02.1080p.WEB.h264-MED",
            url: "https://example.invalid/old2.mp4",
            category: "sonarr",
            status: "completed",
            createdAt: daysAgo(22),
            completedAt: daysAgo(18),
          },
          {
            id: oldFailedId,
            title: "OldFail.S01E03.1080p.WEB.h264-MED",
            url: "https://example.invalid/oldfail.mp4",
            category: "sonarr",
            status: "failed",
            createdAt: daysAgo(16),
            completedAt: null,
          },
          {
            id: recentId1,
            title: "Recent.S01E01.1080p.WEB.h264-MED",
            url: "https://example.invalid/r1.mp4",
            category: "sonarr",
            status: "completed",
            createdAt: daysAgo(5),
            completedAt: daysAgo(5),
          },
          {
            id: recentId2,
            title: "Recent.S01E02.1080p.WEB.h264-MED",
            url: "https://example.invalid/r2.mp4",
            category: "sonarr",
            status: "completed",
            createdAt: daysAgo(2),
            completedAt: daysAgo(2),
          },
          {
            id: recentId3,
            title: "Recent.S01E03.1080p.WEB.h264-MED",
            url: "https://example.invalid/r3.mp4",
            category: "sonarr",
            status: "completed",
            createdAt: daysAgo(1),
            completedAt: daysAgo(1),
          },
          {
            id: oldQueuedId,
            title: "ActiveQueued.S01E01.1080p.WEB.h264-MED",
            url: "https://example.invalid/queued.mp4",
            category: "sonarr",
            status: "queued",
            createdAt: daysAgo(30),
          },
        ],
      });

      // Default 0 / 0 -> disabled no-op.
      clearSettingsCache();
      const disabledResult = await pruneDownloadHistory();
      expect(disabledResult).toMatchObject({ deletedTotal: 0, skippedReason: "disabled" });

      await prisma.config.upsert({
        where: { key: "download.historyRetentionDays" },
        create: { key: "download.historyRetentionDays", value: "10" },
        update: { value: "10" },
      });
      await prisma.config.upsert({
        where: { key: "download.historyMaxEntries" },
        create: { key: "download.historyMaxEntries", value: "2" },
        update: { value: "2" },
      });
      clearSettingsCache();

      // Under PINGUFUNK_WRITES_ENABLED=0 -> strict no-op.
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
      const maintResult = await pruneDownloadHistory();
      expect(maintResult).toMatchObject({ deletedTotal: 0, skippedReason: "writes_disabled" });
      expect(await prisma.download.count({ where: { id: { startsWith: prefix } } })).toBe(7);

      // Re-enable writes -> prunes 3 by age (>10d) + 1 by maxEntries (3 recent -> keep 2 newest).
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
      const pruned = await pruneDownloadHistory();
      expect(pruned).toEqual({ deletedByAge: 3, deletedByCap: 1, deletedTotal: 4 });

      // Remaining rows: recentId2, recentId3, and active oldQueuedId.
      const remaining = await prisma.download.findMany({
        where: { id: { startsWith: prefix } },
        select: { id: true },
      });
      expect(remaining.map((r) => r.id).sort()).toEqual([oldQueuedId, recentId2, recentId3].sort());

      // Pruned DB row's file on disk MUST remain untouched!
      expect(existsSync(retainedFile)).toBe(true);
    } finally {
      await prisma.config.deleteMany({
        where: {
          key: {
            in: [
              "download.historyRetentionDays",
              "download.historyMaxEntries",
              "internal.workerLease.v1",
            ],
          },
        },
      });
      await prisma.download.deleteMany({ where: { id: { startsWith: prefix } } });
      clearSettingsCache();
    }
  }, 30000);

  it(`exposes read-only /api/system/orphans under maintenance and enforces CSRF/traversal/DB guards on POST on real ${provider}`, async () => {
    directory = mkdtempSync(path.join(tmpdir(), "pingufunk-f32-orphans-"));
    let url = `file:${path.join(directory, "database.sqlite")}`;
    if (provider === "postgresql") {
      const target = new URL(pgUrl!);
      target.searchParams.set("schema", "p15_reads");
      url = target.href;
    }
    const completeRoot = path.join(directory, "downloads");
    const tempRoot = path.join(completeRoot, "incomplete");
    const mappedRoot = "/mapped/arr/downloads";
    vi.stubEnv("DATABASE_URL", url);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("DOWNLOAD_FOLDER_PATH", completeRoot);
    vi.stubEnv("DOWNLOAD_TEMP_PATH", tempRoot);
    vi.stubEnv("DOWNLOAD_FOLDER_PATH_MAPPING", mappedRoot);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    expect(
      spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
        env: process.env,
        encoding: "utf8",
        timeout: 30000,
      }).status
    ).toBe(0);
    vi.resetModules();
    const { prisma } = await import("@/lib/db");
    disconnect = () => prisma.$disconnect();
    const { clearSettingsCache } = await import("@/lib/settings");

    const prefix = `f32-${randomUUID()}`;
    const mappedJobId = `${prefix}-mapped`;
    const orphanCompleteDir = path.join(completeRoot, "sonarr", "stale-orphan-dir");
    const orphanCompleteFile = path.join(orphanCompleteDir, "Orphan.S01E01.mkv");
    const orphanTempDir = path.join(tempRoot, "stale-temp-dir");
    const orphanTempFile = path.join(orphanTempDir, "temp.part");
    const freshFile = path.join(tempRoot, "fresh-active.part");
    const mappedDir = path.join(completeRoot, "radarr", "mapped-movie-dir");
    const mappedLocalFile = path.join(mappedDir, "Movie.2025.mkv");
    const outsideFile = path.join(directory, "outside-secret.txt");
    const linkInComplete = path.join(completeRoot, "sonarr", "link-dir", "link.mkv");

    for (const dir of [orphanCompleteDir, orphanTempDir, mappedDir, path.dirname(linkInComplete)]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(orphanCompleteFile, "orphan-complete-data");
    writeFileSync(orphanTempFile, "orphan-temp-data");
    writeFileSync(freshFile, "fresh-temp-data");
    writeFileSync(mappedLocalFile, "mapped-movie-data");
    writeFileSync(outsideFile, "do-not-touch");
    symlinkSync(outsideFile, linkInComplete);

    const oldDate = new Date(Date.now() - 30 * 60_000);
    for (const f of [orphanCompleteFile, orphanTempFile, mappedLocalFile]) {
      utimesSync(f, oldDate, oldDate);
    }

    try {
      await prisma.config.upsert({
        where: { key: "download.path" },
        create: { key: "download.path", value: completeRoot },
        update: { value: completeRoot },
      });
      clearSettingsCache();

      await prisma.download.create({
        data: {
          id: mappedJobId,
          title: "Movie.2025.1080p.WEB.h264-MED",
          url: "https://example.invalid/movie.mp4",
          category: "radarr",
          status: "completed",
          completedAt: oldDate,
          filePath: path.join(mappedRoot, "radarr", "mapped-movie-dir", "Movie.2025.mkv"),
        },
      });

      const orphansRoute = await import("@/app/api/system/orphans/route");

      // Under PINGUFUNK_WRITES_ENABLED=0: GET succeeds (200), POST fails closed (503).
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
      const getMaint = await orphansRoute.GET();
      expect(getMaint.status).toBe(200);
      const scanBody = (await getMaint.json()) as {
        writesEnabled: boolean;
        items: Array<{ scope: string; relativePath: string }>;
      };
      expect(scanBody.writesEnabled).toBe(false);
      expect(scanBody.items.map((i) => `${i.scope}:${i.relativePath}`)).toEqual([
        "complete:sonarr/stale-orphan-dir/Orphan.S01E01.mkv",
        "temp:stale-temp-dir/temp.part",
      ]);
      expect(JSON.stringify(scanBody)).not.toContain(directory);

      const postMaint = await orphansRoute.POST(
        new NextRequest("http://localhost/api/system/orphans", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            items: [{ scope: "temp", relativePath: "stale-temp-dir/temp.part" }],
          }),
        })
      );
      expect(postMaint.status).toBe(503);

      // Re-enable writes -> verify CSRF (403) and path traversal (400).
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
      const csrfRes = await orphansRoute.POST(
        new NextRequest("http://localhost/api/system/orphans", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://evil.example",
          },
          body: JSON.stringify({
            items: [{ scope: "temp", relativePath: "stale-temp-dir/temp.part" }],
          }),
        })
      );
      expect(csrfRes.status).toBe(403);

      const traversalRes = await orphansRoute.POST(
        new NextRequest("http://localhost/api/system/orphans", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            items: [{ scope: "complete", relativePath: "sonarr/../../outside-secret.txt" }],
          }),
        })
      );
      expect(traversalRes.status).toBe(400);

      // Valid POST deletes the two selected orphans + their empty job dirs, leaving mapped/fresh/symlink intact.
      const deleteRes = await orphansRoute.POST(
        new NextRequest("http://localhost/api/system/orphans", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            items: [
              { scope: "complete", relativePath: "sonarr/stale-orphan-dir/Orphan.S01E01.mkv" },
              { scope: "temp", relativePath: "stale-temp-dir/temp.part" },
            ],
          }),
        })
      );
      expect(deleteRes.status).toBe(200);
      expect(await deleteRes.json()).toMatchObject({
        status: true,
        deleted: 2,
        skipped: 0,
      });
      expect(existsSync(orphanCompleteFile)).toBe(false);
      expect(existsSync(orphanCompleteDir)).toBe(false);
      expect(existsSync(orphanTempFile)).toBe(false);
      expect(existsSync(orphanTempDir)).toBe(false);
      expect(existsSync(mappedLocalFile)).toBe(true);
      expect(existsSync(freshFile)).toBe(true);
      expect(existsSync(outsideFile)).toBe(true);
      expect(lstatSync(linkInComplete).isSymbolicLink()).toBe(true);

      // Paused jobs are counted in /api/system downloads.inQueue and nested staging subdirs
      // inside a failed job's tempJobDir are recursively removed by deleteHistoryItem(delFiles=true).
      const pausedId = `${prefix}-paused-sys`;
      const failedNestedId = `${prefix}-failed-nested`;
      await prisma.download.createMany({
        data: [
          {
            id: pausedId,
            title: "Paused.System.Count.Test",
            url: "https://example.invalid/paused.mp4",
            category: "sonarr",
            status: "paused",
          },
          {
            id: failedNestedId,
            title: "Failed.Nested.Temp.Cleanup",
            url: "https://example.invalid/failed.mp4",
            category: "sonarr",
            status: "failed",
            completedAt: new Date(),
          },
        ],
      });
      const systemRoute = await import("@/app/api/system/route");
      const sysRes = await systemRoute.GET(new NextRequest("http://localhost/api/system"));
      expect(sysRes.status).toBe(200);
      const sysBody = (await sysRes.json()) as { downloads: { inQueue: number } };
      expect(sysBody.downloads.inQueue).toBe(1);

      const { jobDirectoryName } = await import("@/lib/download-paths");
      const { deleteHistoryItem } = await import("@/downloads/history");
      const nestedTempJobDir = path.join(
        tempRoot,
        jobDirectoryName("Failed.Nested.Temp.Cleanup", failedNestedId)
      );
      const nestedSubdir = path.join(nestedTempJobDir, ".audio-language-sub");
      const nestedFile = path.join(nestedSubdir, "track.mka");
      mkdirSync(nestedSubdir, { recursive: true });
      writeFileSync(nestedFile, "audio-temp");
      // Symlink pointing outside tempJobDir must NOT be traversed or have its target deleted.
      const escapedTargetDir = path.join(path.dirname(outsideFile), "symlink-target-dir");
      const escapedTargetFile = path.join(escapedTargetDir, "preserve.txt");
      mkdirSync(escapedTargetDir, { recursive: true });
      writeFileSync(escapedTargetFile, "keep-me");
      symlinkSync(escapedTargetDir, path.join(nestedTempJobDir, "escape-link"));
      expect(await deleteHistoryItem(failedNestedId, true)).toBe(true);
      expect(existsSync(nestedFile)).toBe(false);
      expect(existsSync(nestedSubdir)).toBe(false);
      expect(existsSync(escapedTargetFile)).toBe(true);
    } finally {
      await prisma.download.deleteMany({ where: { id: { startsWith: prefix } } });
      clearSettingsCache();
    }
  }, 30000);
}
