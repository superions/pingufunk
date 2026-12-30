import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { NextRequest } from "next/server";
import { createFakeNzbDownloadUrl, generateFakeNzb, parseNzbContent } from "@/protocol/nzb-release";
import { createJobSpec } from "@/lib/job-spec";
import { normalizeSetting } from "@/lib/settings-schema";
import { MAX_NZB_BYTES } from "@/lib/enqueue-request";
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
  const workerState = (
    globalThis as Record<
      symbol,
      { processingPromise?: Promise<void> | null; recoveryTimer?: ReturnType<typeof setTimeout> }
    >
  )[Symbol.for("pingufunk.singleton.server.downloadWorker.v1")];
  if (workerState?.recoveryTimer) clearTimeout(workerState.recoveryTimer);
  if (workerState?.processingPromise) {
    await Promise.allSettled([workerState.processingPromise]);
  }
  const { resetCatalogueStore } = await import("@/catalogue/store").catch(() => ({
    resetCatalogueStore: async () => {},
  }));
  await resetCatalogueStore();
  await disconnect?.();
  disconnect = undefined;
  delete (globalThis as { prisma?: unknown }).prisma;
  delete (globalThis as Record<symbol, unknown>)[
    Symbol.for("pingufunk.singleton.server.downloadWorker.v1")
  ];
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
  for (const provider of backends) {
    it(`enforces queue controls, live abort, multipart/gzip/addurl ingress, dynamic categories, API key & schema metadata on ${provider}`, async () => {
      const { prisma, downloadDir, tempDir } = await setupRuntime(provider);
      const { GET: sabGet, POST: sabPost } = await import("@/protocol/sab-api");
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
      const { clearReleaseSigningKeyCache, getReleaseSigningKey } =
        await import("@/lib/release-signing-key");
      clearReleaseSigningKeyCache();
      const signingKey = await getReleaseSigningKey();
      const persistedKeyRow = await prisma.config.findUnique({
        where: { key: "internal.tokenSigningKey.v1" },
      });
      expect(persistedKeyRow?.value).toMatch(/^[a-f0-9]{64}$/);

      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const ownGetPath = createFakeNzbDownloadUrl(
        {
          title: "Force.Item.1080p.WEB.h264-ZDF",
          url: "https://example.invalid/video-force.mp4",
          mediaExpectations: createJobSpec({
            url: "https://example.invalid/video-force.mp4",
            audioLanguage: "deu",
          }),
        },
        signingKey
      );
      const addUrlForm = new URLSearchParams({
        mode: "addurl",
        name: `http://localhost${ownGetPath}`,
        cat: "custom_active",
        priority: "1", // High (Force bypasses global pause per R3.4 and is verified in its own test)
      }).toString();
      const addUrlOk = await sabPost(
        new NextRequest("http://localhost/api", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: addUrlForm,
        })
      );
      expect(addUrlOk.status).toBe(200);
      const highId = (await addUrlOk.json()).nzo_ids[0] as string;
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

      // --- A5.7: Queue ordering (High > Normal > Low), per-job pause/resume/priority/change_cat ---
      const queueResp1 = await sabGet(new NextRequest("http://localhost/api?mode=queue"));
      expect(queueResp1.status).toBe(200);
      const queue1 = (await queueResp1.json()).queue;
      expect(queue1.paused).toBe(true);
      expect(queue1.status).toBe("Paused");
      expect(Number(queue1.diskspacetotal1)).toBeGreaterThan(0);
      expect(Number(queue1.diskspace1)).toBeGreaterThanOrEqual(0);
      expect(queue1.slots.map((s: { nzo_id: string }) => s.nzo_id)).toEqual([
        highId,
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
            new NextRequest(`http://localhost/api?mode=queue&name=priority&value=${lowId}&value2=1`)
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
      // Both lowId and highId now have High priority (1); lowId was enqueued earlier so FIFO puts lowId first.
      expect(queue2.slots.map((s: { nzo_id: string }) => s.nzo_id)).toEqual([
        lowId,
        highId,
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

      // --- A5.7: fullstatus / status / qstatus return real metrics + diskspace + speedlimit ---
      for (const statusMode of ["fullstatus", "status", "qstatus"]) {
        const stResp = await sabGet(new NextRequest(`http://localhost/api?mode=${statusMode}`));
        expect(stResp.status).toBe(200);
        const st = (await stResp.json()).status;
        expect(st.paused).toBe(true);
        expect(st.state).toBe("Paused");
        expect(st.noofslots).toBe(3);
        expect(st.have_warnings).toBe("0");
        expect(st.speedlimit).toBe("0");
        expect(st.speedlimit_abs).toBe("0");
        expect(Number(st.diskspacetotal1)).toBeGreaterThan(0);
        expect(Number(st.diskspacetotal2)).toBeGreaterThan(0);
      }

      // --- F4.1 + R3.4: SABnzbd mode=config&name=set_speedlimit incl. percentages + maintenance/validation ---
      const zeroPercentSpeed = await sabGet(
        new NextRequest("http://localhost/api?mode=config&name=set_speedlimit&value=0%25")
      );
      expect(zeroPercentSpeed.status).toBe(400);
      const negSpeed = await sabGet(
        new NextRequest("http://localhost/api?mode=config&name=set_speedlimit&value=-500")
      );
      expect(negSpeed.status).toBe(400);

      const halfSpeed = await sabGet(
        new NextRequest("http://localhost/api?mode=config&name=set_speedlimit&value=50%25")
      );
      expect(halfSpeed.status).toBe(200);
      expect(await halfSpeed.json()).toEqual({
        status: true,
        speedlimit: "5120",
        speedlimit_abs: String(5120 * 1024),
      });

      const setSpeedGet = await sabGet(
        new NextRequest("http://localhost/api?mode=config&name=set_speedlimit&value=2M")
      );
      expect(setSpeedGet.status).toBe(200);
      expect(await setSpeedGet.json()).toEqual({
        status: true,
        speedlimit: "2048",
        speedlimit_abs: String(2048 * 1024),
      });

      const queueWithLimit = (
        await (await sabGet(new NextRequest("http://localhost/api?mode=queue"))).json()
      ).queue;
      expect(queueWithLimit.speedlimit).toBe("2048");
      expect(queueWithLimit.speedlimit_abs).toBe(String(2048 * 1024));

      const statusWithLimit = (
        await (await sabGet(new NextRequest("http://localhost/api?mode=fullstatus"))).json()
      ).status;
      expect(statusWithLimit.speedlimit).toBe("2048");
      expect(statusWithLimit.speedlimit_abs).toBe(String(2048 * 1024));

      // Maintenance mode returns 503 for set_speedlimit.
      process.env.PINGUFUNK_WRITES_ENABLED = "0";
      const maintSpeed = await sabGet(
        new NextRequest("http://localhost/api?mode=config&name=set_speedlimit&value=500K")
      );
      expect(maintSpeed.status).toBe(503);
      process.env.PINGUFUNK_WRITES_ENABLED = "1";

      // POST mode=config&name=speedlimit&value=100% resets to unlimited ("0").
      const resetSpeedPost = await sabPost(
        new NextRequest("http://localhost/api", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            mode: "config",
            name: "speedlimit",
            value: "100%",
          }).toString(),
        })
      );
      expect(resetSpeedPost.status).toBe(200);
      expect(await resetSpeedPost.json()).toEqual({
        status: true,
        speedlimit: "0",
        speedlimit_abs: "0",
      });
      const statusAfterReset = (
        await (await sabGet(new NextRequest("http://localhost/api?mode=fullstatus"))).json()
      ).status;
      expect(statusAfterReset.speedlimit).toBe("0");
      expect(statusAfterReset.speedlimit_abs).toBe("0");

      // --- A5.8: Optional API-key auth on SAB (version stays public, form/header work, misconfigured fails closed) ---
      const secret = "sab-secret-key-884422";
      process.env.PINGUFUNK_API_KEY = secret;
      expect((await sabGet(new NextRequest("http://localhost/api?mode=version"))).status).toBe(200);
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

      // Token signed before PINGUFUNK_API_KEY was set fails closed (key changed).
      const staleFormAuthResp = await sabPost(
        new NextRequest("http://localhost/api", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            mode: "addurl",
            name: `http://localhost${ownGetPath}`,
            cat: "sonarr",
            apikey: secret,
          }).toString(),
        })
      );
      expect(staleFormAuthResp.status).toBe(400);

      const authedGetPath = createFakeNzbDownloadUrl(
        {
          title: "Authed.Item.1080p.WEB.h264-ZDF",
          url: "https://example.invalid/video-authed.mp4",
          mediaExpectations: createJobSpec({
            url: "https://example.invalid/video-authed.mp4",
            audioLanguage: "deu",
          }),
        },
        await getReleaseSigningKey()
      );
      const formAuthBody = new URLSearchParams({
        mode: "addurl",
        name: `http://localhost${authedGetPath}`,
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
          `http://localhost/api?mode=queue&name=delete&value=${[highId, normalId, lowId, formAuthId].join(",")}`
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
      expect((await sabGet(new NextRequest("http://localhost/api?mode=resume"))).status).toBe(200);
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

      // Idempotent SABnzbd delete: deleting an already-removed history or queue ID returns 200 { status: true }
      // so Sonarr/Radarr duplicate cleanup calls never fail with 404 DownloadClientException.
      const histDelRepeat = await sabGet(
        new NextRequest(
          `http://localhost/api?mode=history&name=delete&value=${histId}&del_files=1&archive=1`
        )
      );
      expect(histDelRepeat.status).toBe(200);
      expect(await histDelRepeat.json()).toEqual({ status: true });

      const queueDelRepeat = await sabGet(
        new NextRequest(`http://localhost/api?mode=queue&name=delete&value=${liveId}&del_files=1`)
      );
      expect(queueDelRepeat.status).toBe(200);
      expect(await queueDelRepeat.json()).toEqual({ status: true });

      // Malformed or empty ID lists still fail closed (409 InvalidDownloadInputError).
      const histDelUnsafe = await sabGet(
        new NextRequest("http://localhost/api?mode=history&name=delete&value=../bad")
      );
      expect(histDelUnsafe.status).toBe(409);
      const histDelEmpty = await sabGet(
        new NextRequest("http://localhost/api?mode=history&name=delete&value=,,,")
      );
      expect(histDelEmpty.status).toBe(409);
    }, 30_000);

    it(`preserves R1.1 addurl subpath+redaction and R1.2 full queue totals + persistent pause across restart on ${provider}`, async () => {
      const { prisma } = await setupRuntime(provider);
      const { GET: sabGet, POST: sabPost } = await import("@/protocol/sab-api");

      // --- R1.2: Paginated mode=queue preserves full-queue header totals matching mode=fullstatus ---
      const baseTime = new Date("2026-10-08T10:00:00Z");
      const mb = 1024 * 1024;
      await prisma.download.createMany({
        data: [
          {
            id: "r12-job-0",
            title: "Active.Downloading.Item",
            url: "https://example.invalid/job-0.mp4",
            category: "sonarr",
            status: "downloading",
            priority: 2,
            progress: 25,
            totalSize: BigInt(100 * mb),
            downloadedBytes: BigInt(25 * mb),
            speed: BigInt(4 * mb),
            createdAt: new Date(baseTime.getTime() + 0),
          },
          {
            id: "r12-job-1",
            title: "Queued.Item.1",
            url: "https://example.invalid/job-1.mp4",
            category: "sonarr",
            status: "queued",
            priority: 1,
            totalSize: BigInt(50 * mb),
            downloadedBytes: BigInt(0),
            speed: BigInt(0),
            createdAt: new Date(baseTime.getTime() + 1000),
          },
          {
            id: "r12-job-2",
            title: "Queued.Item.2",
            url: "https://example.invalid/job-2.mp4",
            category: "sonarr",
            status: "queued",
            priority: 0,
            totalSize: BigInt(40 * mb),
            downloadedBytes: BigInt(0),
            speed: BigInt(0),
            createdAt: new Date(baseTime.getTime() + 2000),
          },
          {
            id: "r12-job-3",
            title: "Queued.Item.3",
            url: "https://example.invalid/job-3.mp4",
            category: "sonarr",
            status: "queued",
            priority: 0,
            totalSize: BigInt(30 * mb),
            downloadedBytes: BigInt(0),
            speed: BigInt(0),
            createdAt: new Date(baseTime.getTime() + 3000),
          },
          {
            id: "r12-job-4",
            title: "Queued.Item.4",
            url: "https://example.invalid/job-4.mp4",
            category: "sonarr",
            status: "queued",
            priority: -1,
            totalSize: BigInt(20 * mb),
            downloadedBytes: BigInt(0),
            speed: BigInt(0),
            createdAt: new Date(baseTime.getTime() + 4000),
          },
        ],
      });

      const pageResp = await sabGet(
        new NextRequest("http://localhost/api?mode=queue&start=2&limit=2")
      );
      expect(pageResp.status).toBe(200);
      const pagedQueue = (await pageResp.json()).queue;
      const fullStatusResp = await sabGet(new NextRequest("http://localhost/api?mode=fullstatus"));
      expect(fullStatusResp.status).toBe(200);
      const fullStatus = (await fullStatusResp.json()).status;

      // Only 2 slots in the requested window, but top-level totals span all 5 active jobs (240 MB total, 215 MB left, 4 MB/s)
      expect(pagedQueue.slots).toHaveLength(2);
      expect(pagedQueue.slots.map((s: { nzo_id: string }) => s.nzo_id)).toEqual([
        "r12-job-2",
        "r12-job-3",
      ]);
      expect(pagedQueue.noofslots).toBe(5);
      expect(pagedQueue.noofslots_total).toBe(5);
      expect(pagedQueue.status).toBe("Downloading");
      expect(pagedQueue.mb).toBe("240.00");
      expect(pagedQueue.mbleft).toBe("215.00");
      expect(pagedQueue.speed).toBe("4.0 MB/s");
      expect(pagedQueue.kbpersec).toBe("4096.0");
      expect(fullStatus).toMatchObject({
        state: pagedQueue.status,
        mb: pagedQueue.mb,
        mbleft: pagedQueue.mbleft,
        speed: pagedQueue.speed,
        kbpersec: pagedQueue.kbpersec,
        noofslots: 5,
      });

      // --- R1.1: mode=addurl accepts own subpath PINGUFUNK_PUBLIC_URL with &apikey=... (0 outbound fetches) ---
      // Pause queue first so enqueued synthetic example.invalid job stays queued without starting a worker transfer.
      await prisma.download.deleteMany();
      expect((await sabGet(new NextRequest("http://localhost/api?mode=pause"))).status).toBe(200);

      const secret = "r11-super-secret-token-9911";
      process.env.PINGUFUNK_API_KEY = secret;
      process.env.PINGUFUNK_PUBLIC_URL = "https://media.example.invalid/pingufunk";
      const { clearReleaseSigningKeyCache, getReleaseSigningKey } =
        await import("@/lib/release-signing-key");
      clearReleaseSigningKeyCache();
      const apiDerivedSigningKey = await getReleaseSigningKey();
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const ownGetPath = createFakeNzbDownloadUrl(
        {
          title: "Subpath.Release.S01E01.1080p.WEB.h264-ARD",
          url: "https://example.invalid/subpath.mp4",
          mediaExpectations: createJobSpec({
            url: "https://example.invalid/subpath.mp4",
            audioLanguage: "deu",
          }),
        },
        apiDerivedSigningKey
      );
      const subpathEnclosureUrl = `https://media.example.invalid/pingufunk${ownGetPath}&apikey=${encodeURIComponent(secret)}`;
      const addUrlSubpathResp = await sabPost(
        // Use the SAME origin as PINGUFUNK_PUBLIC_URL to verify root-path "/" does not shadow "/pingufunk/"
        new NextRequest("https://media.example.invalid/pingufunk/api", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            mode: "addurl",
            name: subpathEnclosureUrl,
            cat: "sonarr",
            apikey: secret,
          }).toString(),
        })
      );
      expect(addUrlSubpathResp.status).toBe(200);
      const subpathJson = await addUrlSubpathResp.json();
      expect(subpathJson.status).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();

      // Invalid foreign URL carrying &apikey=SECRET must fail closed without leaking the secret anywhere
      const { listActivities } = await import("@/lib/activity-log");
      const badAddUrlResp = await sabGet(
        new NextRequest(
          `http://localhost/api?mode=addurl&name=${encodeURIComponent(`https://evil.example${ownGetPath}&apikey=${secret}`)}&cat=sonarr&apikey=${encodeURIComponent(secret)}`
        )
      );
      expect(badAddUrlResp.status).toBe(400);
      const badAddUrlText = await badAddUrlResp.text();
      expect(badAddUrlText).not.toContain(secret);
      expect(JSON.stringify(listActivities())).not.toContain(secret);
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();

      delete process.env.PINGUFUNK_API_KEY;
      delete process.env.PINGUFUNK_PUBLIC_URL;
      await prisma.download.deleteMany();

      // --- R1.2: Global pause persists across simulated server restart and hides internal Config key ---
      await prisma.download.create({
        data: {
          id: "r12-paused-job",
          title: "Paused.Single.Job",
          url: "https://example.invalid/never-start.mp4",
          category: "sonarr",
          status: "paused",
        },
      });
      // Queue is already globally paused (persisted in Config["internal.queue.paused"] = "true")
      expect(
        (await prisma.config.findUnique({ where: { key: "internal.queue.paused" } }))?.value
      ).toBe("true");

      // Simulate a fresh server process restart (wipe process-local worker state + module cache)
      await disconnect?.();
      disconnect = undefined;
      delete (globalThis as { prisma?: unknown }).prisma;
      delete (globalThis as Record<symbol, unknown>)[
        Symbol.for("pingufunk.singleton.server.downloadWorker.v1")
      ];
      vi.resetModules();

      // Re-open in read-only mode (PINGUFUNK_WRITES_ENABLED=0, no worker boot): pause state still visible
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
      const { prisma: prismaAfterRestart } = await import("@/lib/db");
      disconnect = () => prismaAfterRestart.$disconnect();
      const { GET: sabGetRo } = await import("@/protocol/sab-api");

      const roQueue = (
        await (await sabGetRo(new NextRequest("http://localhost/api?mode=queue"))).json()
      ).queue;
      const roFull = (
        await (await sabGetRo(new NextRequest("http://localhost/api?mode=fullstatus"))).json()
      ).status;
      expect(roQueue.paused).toBe(true);
      expect(roQueue.status).toBe("Paused");
      expect(roFull.paused).toBe(true);
      expect(roFull.state).toBe("Paused");

      // Write-gate still returns 503 on pause/resume when PINGUFUNK_WRITES_ENABLED=0
      expect((await sabGetRo(new NextRequest("http://localhost/api?mode=pause"))).status).toBe(503);
      expect((await sabGetRo(new NextRequest("http://localhost/api?mode=resume"))).status).toBe(
        503
      );

      // Re-enable writes with a fresh unhydrated worker state: neither startDownloadProcessing()
      // nor per-item resume may start the queued job while globally paused
      delete (globalThis as Record<symbol, unknown>)[
        Symbol.for("pingufunk.singleton.server.downloadWorker.v1")
      ];
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
      vi.resetModules();
      const { prisma: prismaRestarted } = await import("@/lib/db");
      disconnect = () => prismaRestarted.$disconnect();
      const { GET: sabGetRestarted } = await import("@/protocol/sab-api");
      const { GET: settingsGet } = await import("@/app/api/settings/route");
      const { startDownloadProcessing } = await import("@/server/download-manager");

      // internal.queue.paused must never leak through GET /api/settings
      const settingsResp = await settingsGet(new NextRequest("http://localhost/api/settings"));
      expect(settingsResp.status).toBe(200);
      const settingsBody = (await settingsResp.json()) as Record<string, unknown>;
      expect(settingsBody).not.toHaveProperty("internal.queue.paused");

      // Per-item resume moves row to "queued", but does NOT trigger download while globally paused
      const itemResumeResp = await sabGetRestarted(
        new NextRequest("http://localhost/api?mode=queue&name=resume&value=r12-paused-job")
      );
      expect(itemResumeResp.status).toBe(200);
      await startDownloadProcessing();
      await new Promise((resolve) => setTimeout(resolve, 100));
      const rowStillQueued = await prismaRestarted.download.findUnique({
        where: { id: "r12-paused-job" },
      });
      expect(rowStillQueued?.status).toBe("queued");

      // Remove synthetic unreachable job before global resume so no background transfer races with cleanup
      await prismaRestarted.download.delete({ where: { id: "r12-paused-job" } });

      // Global resume persists "false" and clears paused status
      const resumeAllResp = await sabGetRestarted(
        new NextRequest("http://localhost/api?mode=resume")
      );
      expect(resumeAllResp.status).toBe(200);
      const configRow = await prismaRestarted.config.findUnique({
        where: { key: "internal.queue.paused" },
      });
      expect(configRow?.value).toBe("false");
      const resumedQueue = (
        await (await sabGetRestarted(new NextRequest("http://localhost/api?mode=queue"))).json()
      ).queue;
      expect(resumedQueue.paused).toBe(false);
      expect(resumedQueue.status).toBe("Idle");
      // Wait for any triggered empty-queue drain to settle before disconnecting Prisma in afterEach
      const { getDownloadWorkerState } = await import("@/server/download-worker-state");
      await getDownloadWorkerState().processingPromise;
    }, 30_000);

    it(`estimates realistic HLS size=0 bytes within unmodified Sonarr/Radarr quality bounds via /api/newznab on ${provider}`, async () => {
      const { prisma } = await setupRuntime(provider);
      await prisma.config.upsert({
        where: { key: "matching.minDuration" },
        create: { key: "matching.minDuration", value: "0" },
        update: { value: "0" },
      });
      await prisma.config.upsert({
        where: { key: "download.quality" },
        create: { key: "download.quality", value: "best" },
        update: { value: "best" },
      });

      const { getCatalogueStore, resetCatalogueStore } = await import("@/catalogue/store");
      const { catalogueEntryId } = await import("@/catalogue/types");
      const { saveStoredEnrichment, clearEnrichmentMemoryState } =
        await import("@/sources/enrichment-store");
      clearEnrichmentMemoryState();

      // Unmodified Sonarr/Radarr default Quality Definition MB/min bounds
      const qualityBounds = [
        {
          label: "WEBDL-1080p",
          token: "1080p",
          width: 1920,
          height: 1080,
          minMbPerMin: 12.5,
          maxMbPerMin: 137.3,
        },
        {
          label: "WEBDL-720p",
          token: "720p",
          width: 1280,
          height: 720,
          minMbPerMin: 10.0,
          maxMbPerMin: 67.3,
        },
        {
          label: "WEBDL-480p",
          token: "480p",
          width: 854,
          height: 480,
          minMbPerMin: 2.0,
          maxMbPerMin: 100.0,
        },
      ] as const;

      const durations = [600, 2700] as const; // 10 min and 45 min HLS episodes
      const entries = [];
      for (const duration of durations) {
        for (const q of qualityBounds) {
          const url = `https://cdn.example.invalid/hls/contract-${duration}-${q.token}/master.m3u8`;
          const topic = "HlsSizeContract";
          const title = `HlsSizeContract ${duration}s ${q.token}`;
          entries.push({
            id: catalogueEntryId({
              channel: "ZDF",
              topic,
              title,
              urlVideo: url,
              urlVideoHd: url,
            }),
            channel: "ZDF",
            topic,
            title,
            description: "Synthetic HLS size=0 quality contract fixture",
            duration,
            size: 0, // Real Filmliste HLS rows report 0 bytes
            broadcastAt: 1_760_000_000,
            catalogueUpdatedAt: 1_760_000_000,
            urlWebsite: `https://example.invalid/hls/${duration}/${q.token}`,
            urlVideo: url,
            urlVideoHd: url,
            urlVideoLow: "",
            urlSubtitle: "",
            isNew: true,
          });
          await saveStoredEnrichment(url, {
            sourceModule: "generic",
            audioLanguage: "deu",
            originalVersion: false,
            audioDescription: false,
            signLanguage: false,
            clearSpeech: false,
            width: q.width,
            height: q.height,
            status: "ok",
          });
        }
      }

      const store = getCatalogueStore();
      await store.replaceAll(entries, { syncedAt: new Date("2026-10-08T10:00:00Z") });

      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const { GET: newznabGet } = await import("@/app/api/newznab/route");
      const resp = await newznabGet(
        new NextRequest("http://localhost/api/newznab?t=tvsearch&q=HlsSizeContract&cat=5000")
      );
      expect(resp.status).toBe(200);
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();

      const xml = await resp.text();
      const itemBlocks = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
      expect(itemBlocks).toHaveLength(durations.length * qualityBounds.length);

      for (const duration of durations) {
        for (const q of qualityBounds) {
          const itemXml = itemBlocks.find(
            (block) =>
              block.includes(`${duration}s`) &&
              block.includes(`.${q.token}.`) &&
              block.includes(`.${q.token}.WEB.`)
          );
          expect(itemXml, `Expected ${q.label} item for ${duration}s HLS episode`).toBeDefined();

          const encLength = Number(itemXml!.match(/<enclosure[^>]*length="(\d+)"/)?.[1] ?? "0");
          const attrSize = Number(
            itemXml!.match(/<newznab:attr\s+name="size"\s+value="(\d+)"/)?.[1] ?? "0"
          );
          expect(encLength).toBeGreaterThan(0);
          expect(attrSize).toBe(encLength);

          const mbPerMin = encLength / (1024 * 1024) / (duration / 60);
          expect(mbPerMin).toBeGreaterThanOrEqual(q.minMbPerMin);
          expect(mbPerMin).toBeLessThanOrEqual(q.maxMbPerMin);
        }
      }

      await resetCatalogueStore();
    }, 30_000);

    it(`hydrates zero-latency SourceEnrichment facts and enforces channel filter validation on /api/search on ${provider}`, async () => {
      const { prisma } = await setupRuntime(provider);
      await prisma.config.upsert({
        where: { key: "provider.orf.enabled" },
        create: { key: "provider.orf.enabled", value: "true" },
        update: { value: "true" },
      });
      const { clearSettingsCache } = await import("@/lib/settings");
      clearSettingsCache();
      const { getCatalogueStore, resetCatalogueStore } = await import("@/catalogue/store");
      const { saveStoredEnrichment, clearEnrichmentMemoryState } =
        await import("@/sources/enrichment-store");
      clearEnrichmentMemoryState();
      const { GET: searchGet } = await import("@/app/api/search/route");

      const zdfUrl = "https://cdn.example.invalid/zdf/search-doku-1080.mp4";
      const orfUrl = "https://cdn.example.invalid/orf/search-doku-720.m3u8";
      const inFourDays = new Date(Date.now() + 4 * 86_400_000);

      await getCatalogueStore().replaceAll(
        [
          {
            id: "search-zdf-1",
            channel: "ZDF",
            topic: "Alpenblick",
            title: "Alpenblick Folge 1",
            description: "ZDF Doku",
            duration: 2700,
            size: 500_000_000,
            broadcastAt: 1_760_000_200,
            catalogueUpdatedAt: 1_760_000_200,
            urlWebsite: "https://www.zdf.de/video/alpenblick-1",
            urlVideo: zdfUrl,
            urlVideoHd: zdfUrl,
            urlVideoLow: "",
            urlSubtitle: "",
            isNew: true,
          },
          {
            id: "search-orf-1",
            channel: "ORF",
            topic: "Alpenblick",
            title: "Alpenblick Spezial",
            description: "ORF Doku",
            duration: 2700,
            size: 0,
            broadcastAt: 1_760_000_100,
            catalogueUpdatedAt: 1_760_000_100,
            urlWebsite: "https://on.orf.at/video/14281001/alpenblick",
            urlVideo: orfUrl,
            urlVideoHd: orfUrl,
            urlVideoLow: "",
            urlSubtitle: "",
            isNew: true,
          },
        ],
        { syncedAt: new Date("2026-10-08T10:00:00Z") }
      );

      await saveStoredEnrichment(zdfUrl, {
        sourceModule: "zdf",
        audioLanguage: "de",
        subtitleLanguages: ["de", "fr"],
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        width: 1920,
        height: 1080,
        availableUntil: inFourDays,
        status: "ok",
      });
      await saveStoredEnrichment(orfUrl, {
        sourceModule: "orf",
        audioLanguage: "de",
        subtitleLanguages: ["de"],
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        width: 1280,
        height: 720,
        status: "ok",
      });

      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const allResp = await searchGet(new NextRequest("http://localhost/api/search?q=Alpenblick"));
      expect(allResp.status).toBe(200);
      expect(fetchSpy).not.toHaveBeenCalled();
      const allBody = (await allResp.json()) as {
        channels: string[];
        results: Array<{
          channel: string;
          resolution?: string;
          audioLanguage?: string;
          subtitleLanguages?: string[];
          availableUntil?: string;
        }>;
      };
      expect(allBody.channels).toEqual(["ORF", "ZDF"]);
      expect(allBody.results).toHaveLength(2);
      expect(allBody.results.find((r) => r.channel === "ZDF")).toMatchObject({
        resolution: "1080p",
        audioLanguage: "de",
        subtitleLanguages: ["de", "fr"],
        availableUntil: inFourDays.toISOString(),
      });
      expect(allBody.results.find((r) => r.channel === "ORF")).toMatchObject({
        resolution: "720p",
        audioLanguage: "de",
        subtitleLanguages: ["de"],
      });

      // Exact channel filter keeps full channels[] list while narrowing results
      const zdfOnly = await searchGet(
        new NextRequest("http://localhost/api/search?q=Alpenblick&channel=ZDF")
      );
      expect(zdfOnly.status).toBe(200);
      const zdfBody = (await zdfOnly.json()) as {
        channels: string[];
        results: Array<{ channel: string }>;
      };
      expect(zdfBody.channels).toEqual(["ORF", "ZDF"]);
      expect(zdfBody.results.map((r) => r.channel)).toEqual(["ZDF"]);

      // Invalid & duplicate channel params fail closed with HTTP 400
      for (const badUrl of [
        `http://localhost/api/search?q=Alpenblick&channel=${"A".repeat(65)}`,
        "http://localhost/api/search?q=Alpenblick&channel=ZDF%0AEvil",
        "http://localhost/api/search?q=Alpenblick&channel=ZDF&channel=ARD",
      ]) {
        const badResp = await searchGet(new NextRequest(badUrl));
        expect(badResp.status).toBe(400);
      }

      fetchSpy.mockRestore();
      await resetCatalogueStore();
    }, 30_000);

    it(`enforces R3.4 SAB parity: sizeBytes->totalSize, cat=*, duplicate guard, mode=switch, Force during pause, active-job pause, paused diagnostics & /api/system on ${provider}`, async () => {
      const { prisma } = await setupRuntime(provider);
      vi.stubEnv("DOWNLOAD_FOLDER_PATH_MAPPING", "/remote/arr-downloads");
      const { GET: sabGet, POST: sabPost } = await import("@/protocol/sab-api");
      const { GET: uiDownloadsGet, POST: uiDownloadsPost } =
        await import("@/app/api/downloads/route");
      const { GET: diagGet } = await import("@/app/api/downloads/[id]/diagnostics/route");
      const { GET: systemGet } = await import("@/app/api/system/route");
      const { clearQueueAutoResume } = await import("@/server/download-worker-state");

      try {
        // Pause global queue while verifying queue persistence, filtering, dedupe & reorder.
        expect((await sabGet(new NextRequest("http://localhost/api?mode=pause"))).status).toBe(200);

        // 1. get_config respects DOWNLOAD_FOLDER_PATH_MAPPING, sets category dir, and preserves history_retention="-1".
        const cfgJson = (await (
          await sabGet(new NextRequest("http://localhost/api?mode=get_config"))
        ).json()) as {
          config: {
            misc: { complete_dir: string; history_retention: string };
            categories: Array<{ name: string; dir: string }>;
          };
        };
        expect(cfgJson.config.misc.complete_dir).toBe("/remote/arr-downloads");
        expect(cfgJson.config.misc.history_retention).toBe("-1");
        expect(cfgJson.config.categories.find((c) => c.name === "sonarr")?.dir).toBe("sonarr");
        expect(cfgJson.config.categories.find((c) => c.name === "radarr")?.dir).toBe("radarr");

        // 2. sizeBytes flows from addfile + UI enqueue into Download.totalSize and queue mb/mbleft,
        //    and duplicate addfile returns the existing job ID without creating a 2nd DB row.
        const sizedNzbSonarr = generateFakeNzb({
          title: "Tatort.S2026E01.1080p.WEB.h264-ARD",
          url: "https://example.invalid/tatort-1.mp4",
          sizeBytes: 1_572_864_000, // 1500.0 MB
        });
        const sizedNzbRadarr = generateFakeNzb({
          title: "Alpenfilm.2026.1080p.WEB.h264-ARTE",
          url: "https://example.invalid/alpenfilm.mp4",
          sizeBytes: 2_097_152_000, // 2000.0 MB
        });

        const add1 = await sabPost(
          new NextRequest("http://localhost/api?mode=addfile&cat=sonarr", {
            method: "POST",
            body: sizedNzbSonarr,
          })
        );
        expect(add1.status).toBe(200);
        const sonarrJobId = (await add1.json()).nzo_ids[0] as string;

        // Duplicate addfile for identical active release reuses sonarrJobId (0 extra rows).
        const dupAdd = await sabPost(
          new NextRequest("http://localhost/api?mode=addfile&cat=sonarr", {
            method: "POST",
            body: sizedNzbSonarr,
          })
        );
        expect(dupAdd.status).toBe(200);
        expect((await dupAdd.json()).nzo_ids).toEqual([sonarrJobId]);
        expect(await prisma.download.count()).toBe(1);

        // UI enqueue persists totalSize too.
        const uiAdd = await uiDownloadsPost(
          new NextRequest("http://localhost/api/downloads", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "enqueue", category: "radarr", nzb: sizedNzbRadarr }),
          })
        );
        expect(uiAdd.status).toBe(200);
        const radarrJobId = (await uiAdd.json()).nzo_ids[0] as string;

        const storedSonarr = await prisma.download.findUnique({ where: { id: sonarrJobId } });
        const storedRadarr = await prisma.download.findUnique({ where: { id: radarrJobId } });
        expect(storedSonarr?.totalSize).toBe(BigInt(1_572_864_000));
        expect(storedRadarr?.totalSize).toBe(BigInt(2_097_152_000));

        // 3. cat=* returns BOTH sonarr + radarr; empty filter params do not throw HTTP 400.
        const starQueue = await sabGet(
          new NextRequest("http://localhost/api?mode=queue&cat=*&status=&nzo_ids=")
        );
        expect(starQueue.status).toBe(200);
        const starJson = (await starQueue.json()).queue;
        expect(starJson.slots.map((s: { nzo_id: string }) => s.nzo_id)).toEqual([
          sonarrJobId,
          radarrJobId,
        ]);
        expect(starJson.slots[0].mb).toBe("1500.0");
        expect(starJson.slots[0].mbleft).toBe("1500.0");

        // 4. mode=switch reorders equal-priority queue items deterministically via queueOrder.
        const switchResp = await sabPost(
          new NextRequest("http://localhost/api", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              mode: "switch",
              value: radarrJobId,
              value2: "0",
            }).toString(),
          })
        );
        expect(switchResp.status).toBe(200);
        const afterSwitch = (
          await (await sabGet(new NextRequest("http://localhost/api?mode=queue"))).json()
        ).queue;
        expect(afterSwitch.slots.map((s: { nzo_id: string }) => s.nzo_id)).toEqual([
          radarrJobId,
          sonarrJobId,
        ]);

        // 5. UI /api/downloads GET exposes lanes & speedlimit, and POST reorder + speedlimit work end-to-end.
        expect(
          (
            await uiDownloadsPost(
              new NextRequest("http://localhost/api/downloads", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action: "speedlimit", value: "2M" }),
              })
            )
          ).status
        ).toBe(200);
        const uiSnap = await (
          await uiDownloadsGet(new NextRequest("http://localhost/api/downloads"))
        ).json();
        expect(uiSnap.speedlimit).toBe("2048");
        expect(uiSnap.lanes).toEqual({
          mp4: { active: 0, limit: 4 },
          hls: { active: 0, limit: 1 },
          youtube: { active: 0, limit: 1 },
        });
        expect(
          (
            await uiDownloadsPost(
              new NextRequest("http://localhost/api/downloads", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action: "speedlimit", value: "0" }),
              })
            )
          ).status
        ).toBe(200);

        // 6. Pause a queued job -> /api/downloads/[id]/diagnostics returns HTTP 200 (not 500)
        //    and /api/system includes paused jobs in downloads.inQueue.
        expect(
          (
            await sabGet(
              new NextRequest(`http://localhost/api?mode=queue&name=pause&value=${sonarrJobId}`)
            )
          ).status
        ).toBe(200);
        const diagRes = await diagGet(
          new NextRequest(`http://localhost/api/downloads/${sonarrJobId}/diagnostics`),
          { params: Promise.resolve({ id: sonarrJobId }) }
        );
        expect(diagRes.status).toBe(200);
        expect(await diagRes.json()).toMatchObject({ version: 1, job: "paused" });

        const sysRes = await systemGet(new NextRequest("http://localhost/api/system"));
        expect(sysRes.status).toBe(200);
        expect((await sysRes.json()).downloads.inQueue).toBe(2);

        // Clean those synthetic non-downloadable queue rows before testing real live worker flows.
        expect(
          (
            await sabGet(
              new NextRequest(
                `http://localhost/api?mode=queue&name=delete&value=${sonarrJobId},${radarrJobId}`
              )
            )
          ).status
        ).toBe(200);

        // 7. Live worker verification:
        //    (a) Force priority wakes supervisor and completes a real download EVEN WHILE globally paused,
        //    (b) duplicate addfile against the freshly completed history item returns the same ID,
        //    (c) per-job pause on an actively streaming job aborts transfer cleanly into "paused".
        const validMp4Bytes = Buffer.concat([
          Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]),
          Buffer.alloc(16_384, 0x11),
        ]);
        let stalledStreamRelease!: () => void;
        let stalledHitResolve!: () => void;
        const stalledHit = new Promise<void>((resolve) => {
          stalledHitResolve = resolve;
        });
        httpServer = createServer((req, res) => {
          if (req.url === "/force-fast.mp4") {
            res.writeHead(200, {
              "Content-Type": "video/mp4",
              "Content-Length": String(validMp4Bytes.length),
            });
            res.end(validMp4Bytes);
            return;
          }
          if (req.url === "/pause-slow.mp4") {
            res.writeHead(200, {
              "Content-Type": "video/mp4",
              "Content-Length": String(10 * 1024 * 1024),
            });
            res.write(Buffer.alloc(32_768, 0x22));
            stalledHitResolve();
            const hold = setTimeout(() => res.end(), 20_000);
            stalledStreamRelease = () => {
              clearTimeout(hold);
              res.destroy();
            };
            req.on("close", () => clearTimeout(hold));
            return;
          }
          res.writeHead(404);
          res.end();
        });
        await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", resolve));
        const port = (httpServer.address() as { port: number }).port;

        // (a) Global queue is STILL paused -> enqueue normal job, then promote to Force (priority=2).
        const forceNzb = generateFakeNzb({
          title: "Force.Bypass.S01E01.720p.WEB.h264-ARD",
          url: `http://127.0.0.1:${port}/force-fast.mp4`,
          sizeBytes: validMp4Bytes.length,
        });
        const forceAdd = await sabPost(
          new NextRequest("http://localhost/api?mode=addfile&cat=sonarr", {
            method: "POST",
            body: forceNzb,
          })
        );
        const forceJobId = (await forceAdd.json()).nzo_ids[0] as string;
        expect(
          (
            await sabGet(
              new NextRequest(
                `http://localhost/api?mode=queue&name=priority&value=${forceJobId}&value2=2`
              )
            )
          ).status
        ).toBe(200);

        const deadlineForce = Date.now() + 10_000;
        let forceStatus = "queued";
        while (Date.now() < deadlineForce) {
          const row = await prisma.download.findUnique({ where: { id: forceJobId } });
          forceStatus = row?.status ?? "missing";
          if (forceStatus === "completed" || forceStatus === "failed") break;
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(forceStatus).toBe("completed");

        // (b) Duplicate addfile for freshly completed release reuses forceJobId.
        const dupCompleted = await sabPost(
          new NextRequest("http://localhost/api?mode=addfile&cat=sonarr", {
            method: "POST",
            body: forceNzb,
          })
        );
        expect(dupCompleted.status).toBe(200);
        expect((await dupCompleted.json()).nzo_ids).toEqual([forceJobId]);

        // (c) Start a streaming Force transfer and pause it individually mid-stream -> transitions to "paused".
        const slowNzb = generateFakeNzb({
          title: "Pause.Active.S01E02.720p.WEB.h264-ARD",
          url: `http://127.0.0.1:${port}/pause-slow.mp4`,
          sizeBytes: 10 * 1024 * 1024,
        });
        const slowAdd = await sabPost(
          new NextRequest("http://localhost/api?mode=addfile&cat=sonarr&priority=2", {
            method: "POST",
            body: slowNzb,
          })
        );
        const slowJobId = (await slowAdd.json()).nzo_ids[0] as string;
        await stalledHit;
        const pauseActiveResp = await sabGet(
          new NextRequest(`http://localhost/api?mode=queue&name=pause&value=${slowJobId}`)
        );
        expect(pauseActiveResp.status).toBe(200);
        stalledStreamRelease?.();
        const pausedRow = await prisma.download.findUnique({ where: { id: slowJobId } });
        expect(pausedRow?.status).toBe("paused");
        expect(pausedRow?.speed).toBe(BigInt(0));
      } finally {
        clearQueueAutoResume();
      }
    }, 30_000);
  }
});
