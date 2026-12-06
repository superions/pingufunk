import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
}
