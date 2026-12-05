import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { NextRequest } from "next/server";
import { createFakeNzbDownloadUrl, generateFakeNzb, parseNzbContent } from "@/services/nzb-release";
import { createJobSpec } from "@/lib/job-spec";
import { normalizeSetting } from "@/lib/settings-schema";
import { MAX_NZB_BYTES } from "@/lib/enqueue-request";

const pgEnabled = process.env.PINGUFUNK_REQUIRE_PG_TESTS === "1";
const pgUrl = process.env.PINGUFUNK_TEST_DATABASE_URL;
if (pgEnabled) {
  const target = new URL(pgUrl ?? "");
  if (
    !["postgres:", "postgresql:"].includes(target.protocol) ||
    !["localhost", "127.0.0.1"].includes(target.hostname) ||
    target.pathname !== "/pingufunk_qa"
  ) {
    throw new Error("Disposable loopback PostgreSQL required");
  }
}

let directory: string | undefined;
let disconnect: (() => Promise<void>) | undefined;
let httpServer: Server | undefined;

afterEach(async () => {
  if (httpServer) {
    await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
    httpServer = undefined;
  }
  await disconnect?.();
  disconnect = undefined;
  delete (globalThis as { prisma?: unknown }).prisma;
  delete process.env.PINGUFUNK_API_KEY;
  delete process.env.PINGUFUNK_API_KEY_FILE;
  delete process.env.PINGUFUNK_PUBLIC_URL;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

async function setupRuntime(provider: "sqlite" | "postgresql") {
  directory = mkdtempSync(path.join(tmpdir(), `pingufunk-a5-proto-${provider}-`));
  const downloadDir = path.join(directory, "downloads");
  const tempDir = path.join(directory, "incomplete");
  mkdirSync(downloadDir, { recursive: true });
  mkdirSync(tempDir, { recursive: true });

  let url = `file:${path.join(directory, "database.sqlite")}`;
  if (provider === "postgresql") {
    const target = new URL(pgUrl!);
    target.searchParams.set("schema", "a5_protocol");
    url = target.href;
  }

  vi.stubEnv("DATABASE_URL", url);
  vi.stubEnv("DATABASE_URL_FILE", undefined);
  vi.stubEnv("DATABASE_PROVIDER", provider);
  vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
  vi.stubEnv("DOWNLOAD_FOLDER_PATH", downloadDir);
  vi.stubEnv("DOWNLOAD_TEMP_PATH", tempDir);

  expect(
    spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
      env: process.env,
      encoding: "utf8",
      timeout: 30_000,
    }).status
  ).toBe(0);

  vi.resetModules();
  const { prisma } = await import("@/lib/db");
  disconnect = () => prisma.$disconnect();

  // Clean schema state before each test run
  await prisma.enqueueIntent.deleteMany();
  await prisma.download.deleteMany();
  await prisma.config.deleteMany();
  await prisma.arrEpisode.deleteMany();
  await prisma.arrSeries.deleteMany();
  await prisma.sourceEnrichment.deleteMany();

  await prisma.config.upsert({
    where: { key: "download.path" },
    create: { key: "download.path", value: downloadDir },
    update: { value: downloadDir },
  });
  await prisma.config.upsert({
    where: { key: "download.convertToMkv" },
    create: { key: "download.convertToMkv", value: "false" },
    update: { value: "false" },
  });

  const { setQueuePaused } = await import("@/server/download-worker-state");
  setQueuePaused(false);

  return { prisma, downloadDir, tempDir };
}

function buildMultipart(
  boundary: string,
  parts: Array<{ name: string; value: string; filename?: string; contentType?: string }>
): string {
  const chunks: string[] = [];
  for (const part of parts) {
    let header = `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"`;
    if (part.filename !== undefined) header += `; filename="${part.filename}"`;
    header += "\r\n";
    if (part.contentType) header += `Content-Type: ${part.contentType}\r\n`;
    chunks.push(`${header}\r\n${part.value}\r\n`);
  }
  chunks.push(`--${boundary}--\r\n`);
  return chunks.join("");
}

describe("A5.5–A5.8 dual-backend protocol contracts (SABnzbd queue, abort, ingress, categories & metadata)", () => {
  for (const provider of ["sqlite", "postgresql"] as const) {
    it.skipIf(provider === "postgresql" && !pgEnabled)(
      `enforces queue controls, live abort, multipart/gzip/addurl ingress, dynamic categories, API key & schema metadata on ${provider}`,
      async () => {
        const { prisma, downloadDir, tempDir } = await setupRuntime(provider);
        const { GET: sabGet, POST: sabPost } = await import("@/services/sab-api");
        const { replaceSonarrSnapshot, findArrSeriesByExternalId } =
          await import("@/inventory/store");
        const { saveStoredEnrichment, getStoredEnrichment } =
          await import("@/sources/enrichment-store");

        // --- A5.5: ArrSeries external IDs + seriesType & SourceEnrichment subtitles on real DB ---
        await replaceSonarrSnapshot([
          {
            series: {
              sonarrId: 701,
              tvdbId: 88001,
              title: "Tagesmagazin",
              aliases: ["Daily Show"],
              monitored: true,
              seriesType: "daily",
              imdbId: "tt8800100",
              tmdbId: 99001,
              tvMazeId: 55001,
              tvRageId: 44001,
            },
            episodes: [],
          },
        ]);
        const byImdb = await findArrSeriesByExternalId({ imdbId: "8800100" });
        expect(byImdb).toMatchObject({
          tvdbId: 88001,
          seriesType: "daily",
          imdbId: "tt8800100",
          tmdbId: 99001,
          tvMazeId: 55001,
          tvRageId: 44001,
        });
        expect((await findArrSeriesByExternalId({ tmdbId: 99001 }))?.tvdbId).toBe(88001);
        expect((await findArrSeriesByExternalId({ tvMazeId: 55001 }))?.tvdbId).toBe(88001);
        expect((await findArrSeriesByExternalId({ tvRageId: 44001 }))?.tvdbId).toBe(88001);

        await saveStoredEnrichment("https://example.org/ard/show/1", {
          sourceModule: "ard",
          audioLanguage: "deu",
          subtitleLanguages: ["deu", "fra"],
          originalVersion: false,
          audioDescription: false,
          signLanguage: false,
          clearSpeech: false,
          extraJson: JSON.stringify({ bandwidthBps: 4_500_000 }),
          status: "ok",
        });
        const enriched = await getStoredEnrichment("https://example.org/ard/show/1");
        expect(JSON.parse(enriched?.subtitleLanguagesJson ?? "null")).toEqual(["deu", "fra"]);
        expect(JSON.parse(enriched?.extraJson ?? "null")).toMatchObject({
          bandwidthBps: 4_500_000,
        });

        // --- A5.8: download.categories strict validation (rejects path traversal) ---
        expect(normalizeSetting("download.categories", "anime,doku_hd,kids-1")).toBe(
          "anime,doku_hd,kids-1"
        );
        expect(normalizeSetting("download.categories", "../escape")).toBeNull();
        expect(normalizeSetting("download.categories", "ok,bad/slash")).toBeNull();
        await prisma.config.upsert({
          where: { key: "download.categories" },
          create: { key: "download.categories", value: "doku_hd,anime" },
          update: { value: "doku_hd,anime" },
        });

        // Pause global queue first so enqueue tests inspect deterministic queue state before worker consumes them
        const pauseGlobal = await sabGet(new NextRequest("http://localhost/api?mode=pause"));
        expect(pauseGlobal.status).toBe(200);
        expect(await pauseGlobal.json()).toEqual({ status: true });

        // --- A5.8: NZB 1.1 round-trip + multipart/form-data + priority -100->0 + nzbname override ---
        const spec = createJobSpec({
          url: "https://example.invalid/video-a.mp4",
          audioLanguage: "deu",
        });
        const nzb11 = generateFakeNzb({
          title: "Original.Title.1080p.WEB.h264-ARD",
          url: "https://example.invalid/video-a.mp4",
          mediaExpectations: spec,
          category: "TV > HD",
          language: "German",
        });
        expect(parseNzbContent(nzb11)).toMatchObject({
          title: "Original.Title.1080p.WEB.h264-ARD",
          url: "https://example.invalid/video-a.mp4",
          category: "TV > HD",
          language: "German",
          mediaExpectations: spec,
        });

        const boundary = "----PingufunkBoundary77";
        const multipartBody = buildMultipart(boundary, [
          { name: "mode", value: "addfile" },
          { name: "cat", value: "doku_hd" },
          { name: "priority", value: "-100" }, // Sonarr/Radarr default -> 0
          { name: "nzbname", value: "Override.Title.1080p.WEB.h264-ARD" },
          {
            name: "name",
            value: nzb11,
            filename: "release.nzb",
            contentType: "application/x-nzb",
          },
        ]);
        const mpResp = await sabPost(
          new NextRequest("http://localhost/api", {
            method: "POST",
            headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
            body: multipartBody,
          })
        );
        expect(mpResp.status).toBe(200);
        const mpJson = await mpResp.json();
        expect(mpJson.status).toBe(true);
        const normalId = mpJson.nzo_ids[0] as string;
        const normalRow = await prisma.download.findUnique({ where: { id: normalId } });
        expect(normalRow).toMatchObject({
          title: "Override.Title.1080p.WEB.h264-ARD",
          category: "doku_hd",
          priority: 0,
          status: "queued",
        });

        // Query vs Form conflict rejection + truncated multipart rejection
        const conflictResp = await sabPost(
          new NextRequest("http://localhost/api?cat=sonarr", {
            method: "POST",
            headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
            body: multipartBody,
          })
        );
        expect(conflictResp.status).toBe(400);
        expect(await conflictResp.json()).toMatchObject({
          status: false,
          error: expect.any(String),
        });

        const truncatedResp = await sabPost(
          new NextRequest("http://localhost/api", {
            method: "POST",
            headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
            body: multipartBody.replace(`--${boundary}--`, ""),
          })
        );
        expect(truncatedResp.status).toBe(400);
        expect(await truncatedResp.json()).toMatchObject({
          status: false,
          error: expect.any(String),
        });

        // Raw NZB XML posted with default curl Content-Type (application/x-www-form-urlencoded) must enqueue cleanly
        const rawFormTypeResp = await sabPost(
          new NextRequest("http://localhost/api/download?mode=addfile&cat=sonarr", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: nzb11,
          })
        );
        expect(rawFormTypeResp.status).toBe(200);
        const rawFormId = (await rawFormTypeResp.json()).nzo_ids[0] as string;
        await prisma.download.delete({ where: { id: rawFormId } });

        // Content-Encoding: gzip valid NZB succeeds + gzip bomb (> MAX_NZB_BYTES) fails with 413
        const gzippedNzb = gzipSync(Buffer.from(nzb11, "utf8"));
        const gzOk = await sabPost(
          new NextRequest("http://localhost/api?mode=addfile&cat=sonarr&priority=-1", {
            method: "POST",
            headers: {
              "Content-Type": "application/x-nzb",
              "Content-Encoding": "gzip",
            },
            body: gzippedNzb,
          })
        );
        expect(gzOk.status).toBe(200);
        const lowId = (await gzOk.json()).nzo_ids[0] as string;

        const gzipBomb = gzipSync(Buffer.alloc(MAX_NZB_BYTES + 65_536, "A"));
        const gzBombResp = await sabPost(
          new NextRequest("http://localhost/api?mode=addfile&cat=sonarr", {
            method: "POST",
            headers: {
              "Content-Type": "application/x-nzb",
              "Content-Encoding": "gzip",
            },
            body: gzipBomb,
          })
        );
        expect(gzBombResp.status).toBe(413);
        expect(await gzBombResp.json()).toMatchObject({ status: false, error: expect.any(String) });

        // --- A5.8: SSRF-safe zero-network mode=addurl (form-urlencoded + GET) ---
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        const ownGetPath = createFakeNzbDownloadUrl({
          title: "Force.Item.1080p.WEB.h264-ZDF",
          url: "https://example.invalid/video-force.mp4",
          mediaExpectations: createJobSpec({
            url: "https://example.invalid/video-force.mp4",
            audioLanguage: "deu",
          }),
        });
        const addUrlForm = new URLSearchParams({
          mode: "addurl",
          name: `http://localhost${ownGetPath}`,
          cat: "custom_active",
          priority: "2", // Force
        }).toString();
        const addUrlOk = await sabPost(
          new NextRequest("http://localhost/api", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: addUrlForm,
          })
        );
        expect(addUrlOk.status).toBe(200);
        const forceId = (await addUrlOk.json()).nzo_ids[0] as string;
        expect(fetchSpy).not.toHaveBeenCalled();

        // SSRF attacks against addurl must ALL be rejected with 0 outbound fetch calls
        for (const badTarget of [
          `https://evil.example${ownGetPath}`,
          `http://127.0.0.1:8989${ownGetPath}`,
          "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
          "http://localhost/api/settings",
          "file:///etc/passwd",
        ]) {
          const ssrfResp = await sabGet(
            new NextRequest(
              `http://localhost/api?mode=addurl&name=${encodeURIComponent(badTarget)}&cat=sonarr`
            )
          );
          expect(ssrfResp.status).toBe(400);
          expect(await ssrfResp.json()).toMatchObject({ status: false, error: expect.any(String) });
        }
        expect(fetchSpy).not.toHaveBeenCalled();
        fetchSpy.mockRestore();

        // --- A5.7: Queue ordering (Force > Normal > Low), per-job pause/resume/priority/change_cat ---
        const queueResp1 = await sabGet(new NextRequest("http://localhost/api?mode=queue"));
        expect(queueResp1.status).toBe(200);
        const queue1 = (await queueResp1.json()).queue;
        expect(queue1.paused).toBe(true);
        expect(queue1.status).toBe("Paused");
        expect(Number(queue1.diskspacetotal1)).toBeGreaterThan(0);
        expect(Number(queue1.diskspace1)).toBeGreaterThanOrEqual(0);
        expect(queue1.slots.map((s: { nzo_id: string }) => s.nzo_id)).toEqual([
          forceId,
          normalId,
          lowId,
        ]);

        // Pause single item, change priority & change category
        expect(
          (
            await sabGet(
              new NextRequest(`http://localhost/api?mode=queue&name=pause&value=${normalId}`)
            )
          ).status
        ).toBe(200);
        expect(
          (
            await sabGet(
              new NextRequest(
                `http://localhost/api?mode=queue&name=priority&value=${lowId}&value2=1`
              )
            )
          ).status
        ).toBe(200);
        expect(
          (
            await sabGet(
              new NextRequest(
                `http://localhost/api?mode=queue&name=change_cat&value=${lowId}&value2=tv`
              )
            )
          ).status
        ).toBe(200);

        const queueResp2 = await sabGet(new NextRequest("http://localhost/api?mode=queue"));
        const queue2 = (await queueResp2.json()).queue;
        expect(queue2.slots.map((s: { nzo_id: string }) => s.nzo_id)).toEqual([
          forceId,
          lowId,
          normalId,
        ]);
        expect(queue2.slots.find((s: { nzo_id: string }) => s.nzo_id === normalId)?.status).toBe(
          "Paused"
        );
        expect(queue2.slots.find((s: { nzo_id: string }) => s.nzo_id === lowId)).toMatchObject({
          cat: "tv",
          priority: "High",
        });

        // Resume single item
        expect(
          (
            await sabGet(
              new NextRequest(`http://localhost/api?mode=queue&name=resume&value=${normalId}`)
            )
          ).status
        ).toBe(200);
        expect((await prisma.download.findUnique({ where: { id: normalId } }))?.status).toBe(
          "queued"
        );

        // --- A5.8: mode=get_cats & mode=get_config include configured + active categories ---
        const catsResp = await sabGet(new NextRequest("http://localhost/api?mode=get_cats"));
        expect(catsResp.status).toBe(200);
        const catsJson = await catsResp.json();
        expect(catsJson.categories).toEqual(
          expect.arrayContaining(["*", "sonarr", "radarr", "doku_hd", "anime", "custom_active"])
        );
        const cfgResp = await sabGet(new NextRequest("http://localhost/api?mode=get_config"));
        const cfgNames = (await cfgResp.json()).config.categories.map(
          (c: { name: string }) => c.name
        );
        expect(cfgNames).toEqual(
          expect.arrayContaining(["sonarr", "doku_hd", "anime", "custom_active"])
        );

        // --- A5.7: fullstatus / status / qstatus return real metrics + diskspace ---
        for (const statusMode of ["fullstatus", "status", "qstatus"]) {
          const stResp = await sabGet(new NextRequest(`http://localhost/api?mode=${statusMode}`));
          expect(stResp.status).toBe(200);
          const st = (await stResp.json()).status;
          expect(st.paused).toBe(true);
          expect(st.state).toBe("Paused");
          expect(st.noofslots).toBe(3);
          expect(st.have_warnings).toBe("0");
          expect(Number(st.diskspacetotal1)).toBeGreaterThan(0);
          expect(Number(st.diskspacetotal2)).toBeGreaterThan(0);
        }

        // --- A5.8: Optional API-key auth on SAB (version stays public, form/header work, misconfigured fails closed) ---
        const secret = "sab-secret-key-884422";
        process.env.PINGUFUNK_API_KEY = secret;
        expect((await sabGet(new NextRequest("http://localhost/api?mode=version"))).status).toBe(
          200
        );
        const deniedSab = await sabGet(new NextRequest("http://localhost/api?mode=get_cats"));
        expect(deniedSab.status).toBe(401);
        const deniedSabJson = await deniedSab.json();
        expect(deniedSabJson).toEqual({ status: false, error: "API Key Incorrect" });
        expect(JSON.stringify(deniedSabJson)).not.toContain(secret);

        const headerAllowed = await sabGet(
          new NextRequest("http://localhost/api?mode=get_cats", {
            headers: { "X-Api-Key": secret },
          })
        );
        expect(headerAllowed.status).toBe(200);

        const formAuthBody = new URLSearchParams({
          mode: "addurl",
          name: `http://localhost${ownGetPath}`,
          cat: "sonarr",
          apikey: secret,
        }).toString();
        const formAuthResp = await sabPost(
          new NextRequest("http://localhost/api", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: formAuthBody,
          })
        );
        expect(formAuthResp.status).toBe(200);
        const formAuthId = (await formAuthResp.json()).nzo_ids[0] as string;

        // Misconfigured secret file fails closed with HTTP 503
        delete process.env.PINGUFUNK_API_KEY;
        process.env.PINGUFUNK_API_KEY_FILE = "/nonexistent/sab-key.secret";
        const misconfSab = await sabGet(new NextRequest("http://localhost/api?mode=queue"));
        expect(misconfSab.status).toBe(503);
        expect(await misconfSab.json()).toMatchObject({ status: false, error: expect.any(String) });
        delete process.env.PINGUFUNK_API_KEY_FILE;

        // Bulk delete those synthetic queued items via comma-separated list
        const bulkDel = await sabGet(
          new NextRequest(
            `http://localhost/api?mode=queue&name=delete&value=${[forceId, normalId, lowId, formAuthId].join(",")}`
          )
        );
        expect(bulkDel.status).toBe(200);
        expect(await prisma.download.count()).toBe(0);

        // --- A5.7: Real live-abort test during active streaming download ---
        let releaseServerStream!: () => void;
        let serverHitResolve!: () => void;
        const serverHit = new Promise<void>((resolve) => {
          serverHitResolve = resolve;
        });
        httpServer = createServer((_req, res) => {
          res.writeHead(200, {
            "Content-Type": "video/mp4",
            "Content-Length": String(10 * 1024 * 1024),
          });
          // Send initial chunk so staging file is created on disk, then stall until aborted
          res.write(Buffer.alloc(65_536, 0x42));
          serverHitResolve();
          const hold = setTimeout(() => res.end(), 30_000);
          releaseServerStream = () => {
            clearTimeout(hold);
            res.destroy();
          };
          res.on("close", () => clearTimeout(hold));
        });
        await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", resolve));
        const addr = httpServer.address();
        if (!addr || typeof addr === "string") throw new Error("Server address unavailable");
        const slowUrl = `http://127.0.0.1:${addr.port}/slow-stream.mp4`;

        // Resume global queue & enqueue live download
        expect((await sabGet(new NextRequest("http://localhost/api?mode=resume"))).status).toBe(
          200
        );
        const liveNzb = generateFakeNzb({
          title: "Live.Abort.Test.S01E01.1080p.WEB.h264-ARD",
          url: slowUrl,
          mediaExpectations: createJobSpec({ url: slowUrl, audioLanguage: null }),
        });
        const liveEnqueue = await sabPost(
          new NextRequest("http://localhost/api?mode=addfile&cat=sonarr", {
            method: "POST",
            body: liveNzb,
          })
        );
        expect(liveEnqueue.status).toBe(200);
        const liveId = (await liveEnqueue.json()).nzo_ids[0] as string;

        // Wait until the worker genuinely starts downloading from the local streaming server
        await serverHit;
        await vi.waitFor(async () => {
          const row = await prisma.download.findUnique({ where: { id: liveId } });
          expect(row?.status).toBe("downloading");
        });

        // Verify live queue & fullstatus report "Downloading" while active
        const liveStatus = (
          await (await sabGet(new NextRequest("http://localhost/api?mode=fullstatus"))).json()
        ).status;
        expect(liveStatus.state).toBe("Downloading");

        // Delete the actively downloading job via SAB API
        const abortStarted = Date.now();
        const delLiveResp = await sabGet(
          new NextRequest(`http://localhost/api?mode=queue&name=delete&value=${liveId}&del_files=1`)
        );
        expect(delLiveResp.status).toBe(200);
        expect(await delLiveResp.json()).toEqual({ status: true });
        expect(Date.now() - abortStarted).toBeLessThan(5_000);
        releaseServerStream?.();

        // Wait briefly and verify: DB row stays deleted (NEVER rewritten as "failed") & temp dir cleaned!
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(await prisma.download.findUnique({ where: { id: liveId } })).toBeNull();
        expect(readdirSync(tempDir)).toEqual([]);

        // --- A5.7: history delete=all with del_files=1 cleans empty job directory non-recursively ---
        const { jobDirectoryName } = await import("@/lib/download-paths");
        const histId = "11111111-1111-4111-8111-111111111111";
        const histTitle = "Completed.Show.S01E01";
        const catDir = path.join(downloadDir, "sonarr");
        const jobDir = path.join(catDir, jobDirectoryName(histTitle, histId));
        mkdirSync(jobDir, { recursive: true });
        const histFile = path.join(jobDir, `${histTitle}.mp4`);
        writeFileSync(histFile, "synthetic-media");
        await prisma.download.create({
          data: {
            id: histId,
            title: histTitle,
            url: "https://example.invalid/completed.mp4",
            category: "sonarr",
            status: "completed",
            progress: 100,
            filePath: histFile,
            size: BigInt(15),
            completedAt: new Date(),
          },
        });
        const histDel = await sabGet(
          new NextRequest("http://localhost/api?mode=history&name=delete&value=all&del_files=1")
        );
        expect(histDel.status).toBe(200);
        expect(await prisma.download.count()).toBe(0);
        expect(existsSync(histFile)).toBe(false);
        expect(existsSync(jobDir)).toBe(false);
        expect(existsSync(catDir)).toBe(true); // Category root must remain intact!
      },
      30_000
    );
  }
});
