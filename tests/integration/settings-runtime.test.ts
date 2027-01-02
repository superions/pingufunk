import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { NextRequest } from "next/server";
import { selectedTestBackends } from "./backend-selection";

// Network providers are not part of the persistence contract.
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
afterEach(async () => {
  await disconnect?.();
  disconnect = undefined;
  delete (globalThis as { prisma?: unknown }).prisma;
  delete process.env.PINGUFUNK_API_KEY;
  delete process.env.PINGUFUNK_API_KEY_FILE;
  vi.unstubAllEnvs();
  vi.resetModules();
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

for (const provider of backends) {
  it(`atomically persists normalized settings on real ${provider}, including second-write failure and restart`, async () => {
    directory = mkdtempSync(path.join(tmpdir(), "pingufunk-p12-settings-"));
    let url = `file:${path.join(directory, "database.sqlite")}`;
    if (provider === "postgresql") {
      const target = new URL(pgUrl!);
      target.searchParams.set("schema", "p12_settings");
      url = target.href;
    }
    vi.stubEnv("DATABASE_URL", url);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    const migrated = spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
      env: process.env,
      encoding: "utf8",
      timeout: 30_000,
    });
    // Do not print connection diagnostics, even on a failed test.
    expect(migrated.status).toBe(0);
    vi.resetModules();
    let { prisma } = await import("@/lib/db");
    disconnect = () => prisma.$disconnect();
    const { POST, GET } = await import("@/app/api/settings/route");
    const { getSetting, clearSettingsCache } = await import("@/lib/settings");
    const post = (body: unknown) =>
      POST(
        new NextRequest("http://localhost/api/settings", {
          method: "POST",
          body: JSON.stringify(body),
        })
      );
    await prisma.config.deleteMany(); // Only the disposable owned schema/file.
    const saved = await post({
      "matching.strategy": "fuzzy",
      "matching.sonarr.tolerancePercent": "015",
    });
    expect(saved.status).toBe(200);
    expect((await saved.json()).settings).toEqual({
      "matching.strategy": "fuzzy",
      "matching.sonarr.tolerancePercent": "15",
    });
    expect(await getSetting("matching.strategy")).toBe("fuzzy");

    // Deprecated server-only yt-dlp path is rejected on POST /api/settings (400), while a
    // historical DB row never breaks GET /api/settings.
    const rejectedYtdlp = await post({ "download.ytdlpPath": "/tmp/custom-yt-dlp" });
    expect(rejectedYtdlp.status).toBe(400);
    await prisma.config.create({ data: { key: "download.ytdlpPath", value: "/legacy/yt-dlp" } });
    const legacyGet = await GET(new NextRequest("http://localhost/api/settings"));
    expect(legacyGet.status).toBe(200);
    await prisma.config.delete({ where: { key: "download.ytdlpPath" } });

    // Database-native fault: the first statement is legal; only the second
    // fails. Promise.all without a transaction leaves a partial policy.
    if (provider === "sqlite") {
      await prisma.$executeRawUnsafe(
        `CREATE TRIGGER p12_reject_setting BEFORE INSERT ON Config WHEN NEW.key = 'matching.movie.tolerancePercent' BEGIN SELECT RAISE(ABORT, 'synthetic settings fault'); END`
      );
    } else {
      await prisma.$executeRawUnsafe(
        `ALTER TABLE "Config" ADD CONSTRAINT p12_reject_setting CHECK (key <> 'matching.movie.tolerancePercent')`
      );
    }
    try {
      const failed = await post({
        "matching.strategy": "strict",
        "matching.movie.tolerancePercent": "12",
      });
      expect(failed.status).toBe(500);
      expect((await failed.json()).committed).toBe("unknown");
      expect(await getSetting("matching.strategy")).toBe("fuzzy");
      expect(
        await prisma.config.findUnique({ where: { key: "matching.movie.tolerancePercent" } })
      ).toBeNull();
    } finally {
      await prisma.$executeRawUnsafe(
        provider === "sqlite"
          ? "DROP TRIGGER p12_reject_setting"
          : `ALTER TABLE "Config" DROP CONSTRAINT p12_reject_setting`
      );
    }
    for (const body of [
      { "matching.strategy": null },
      { "matching.strategy": {} },
      { "unknown.product": "true" },
      { "matching.movie.yearTolerance": "0" },
    ]) {
      expect((await post(body)).status).toBe(400);
    }
    expect(await getSetting("matching.strategy")).toBe("fuzzy");
    expect(
      (await post({ "matching.strategy": "strict", "matching.movie.yearTolerance": "02" })).status
    ).toBe(200);
    expect(await getSetting("matching.strategy")).toBe("strict");
    await prisma.config.create({ data: { key: "legacy.retained", value: "keep" } });
    await prisma.config.create({
      data: { key: "matching.movie.tolerancePercent", value: "invalid" },
    });
    clearSettingsCache();
    const readback = await GET(new NextRequest("http://localhost/api/settings"));
    expect(readback.headers.get("X-Pingufunk-Invalid-Settings")).toBe(
      "matching.movie.tolerancePercent"
    );
    expect(await readback.json()).toMatchObject({
      "legacy.retained": "keep",
      "matching.movie.tolerancePercent": "invalid",
      "matching.movie.yearTolerance": "2",
    });
    await prisma.$disconnect();
    delete (globalThis as { prisma?: unknown }).prisma;
    vi.resetModules();
    ({ prisma } = await import("@/lib/db"));
    expect(
      await prisma.config.findUniqueOrThrow({
        where: { key: "matching.sonarr.tolerancePercent" },
      })
    ).toMatchObject({ value: "15" });
    expect(
      await prisma.config.findUniqueOrThrow({ where: { key: "legacy.retained" } })
    ).toMatchObject({ value: "keep" });

    // --- R2.1: download.categories validation & X-Pingufunk-Api-Key-Status header (bulk + single) ---
    const { POST: post2, GET: get2 } = await import("@/app/api/settings/route");
    const { clearSettingsCache: clearCache2 } = await import("@/lib/settings");
    const postAgain = (body: unknown) =>
      post2(
        new NextRequest("http://localhost/api/settings", {
          method: "POST",
          body: JSON.stringify(body),
        })
      );

    const catSaved = await postAgain({
      "download.categories": " tv-mediathek, dokus , tv-mediathek ",
    });
    expect(catSaved.status).toBe(200);
    expect((await catSaved.json()).settings).toEqual({
      "download.categories": "tv-mediathek,dokus",
    });

    const tooManyCategories = Array.from({ length: 33 }, (_, i) => `cat_${i}`).join(",");
    for (const invalidCat of ["../escape", "ok,bad/slash", "..", "ok,", tooManyCategories]) {
      expect((await postAgain({ "download.categories": invalidCat })).status).toBe(400);
    }

    // Status header: missing -> present (no secret leak) -> invalid (fail-closed status, no leak)
    delete process.env.PINGUFUNK_API_KEY;
    delete process.env.PINGUFUNK_API_KEY_FILE;
    clearCache2();
    const bulkMissing = await get2(new NextRequest("http://localhost/api/settings"));
    const singleMissing = await get2(
      new NextRequest("http://localhost/api/settings?key=api.pingufunk.key")
    );
    expect(bulkMissing.headers.get("X-Pingufunk-Api-Key-Status")).toBe("missing");
    expect(singleMissing.headers.get("X-Pingufunk-Api-Key-Status")).toBe("missing");

    const apiKeySecret = "r21-top-secret-api-key-7744";
    process.env.PINGUFUNK_API_KEY = apiKeySecret;
    clearCache2();
    const bulkPresent = await get2(new NextRequest("http://localhost/api/settings"));
    const singlePresent = await get2(
      new NextRequest("http://localhost/api/settings?key=api.pingufunk.key")
    );
    expect(bulkPresent.headers.get("X-Pingufunk-Api-Key-Status")).toBe("present");
    expect(singlePresent.headers.get("X-Pingufunk-Api-Key-Status")).toBe("present");
    expect(await bulkPresent.text()).not.toContain(apiKeySecret);
    expect(await singlePresent.text()).not.toContain(apiKeySecret);

    delete process.env.PINGUFUNK_API_KEY;
    process.env.PINGUFUNK_API_KEY_FILE = "/nonexistent/pingufunk-r21-key.secret";
    clearCache2();
    const bulkInvalid = await get2(new NextRequest("http://localhost/api/settings"));
    const singleInvalid = await get2(
      new NextRequest("http://localhost/api/settings?key=api.pingufunk.key")
    );
    expect(bulkInvalid.status).toBe(200);
    expect(singleInvalid.status).toBe(200);
    expect(bulkInvalid.headers.get("X-Pingufunk-Api-Key-Status")).toBe("invalid");
    expect(singleInvalid.headers.get("X-Pingufunk-Api-Key-Status")).toBe("invalid");
    expect(await bulkInvalid.text()).not.toContain("pingufunk-r21-key.secret");
    expect(await singleInvalid.text()).not.toContain("pingufunk-r21-key.secret");
    delete process.env.PINGUFUNK_API_KEY_FILE;

    // --- E3.4: Config Backup Export -> Reset -> Dry-Run -> Atomic Import (0 secrets!) ---
    const { loadRegistry, saveYoutubeCatalogue } =
      await import("../../src/orchestration/youtube/registry-store");
    const { GET: getYoutubeCatalogue } = await import("../../src/app/api/youtube/catalogue/route");
    const initialYt = await loadRegistry();
    await saveYoutubeCatalogue({
      action: "save",
      revision: initialYt.revision,
      enabled: true,
      registry: {
        version: 1,
        channels: [
          ...initialYt.registry.channels,
          { id: "UC1234567890123456789012", name: "Backup Channel", enabled: true },
        ],
        programMappings: [
          ...initialYt.registry.programMappings,
          {
            kind: "movie",
            channelId: "UC1234567890123456789012",
            sourceId: "dQw4w9WgXcQ",
            name: "Backup Film",
            targetId: 550,
            enabled: true,
          },
        ],
      },
    });
    await prisma.config.createMany({
      data: [
        { key: "api.tvdb.key", value: "legacy-db-tvdb-secret-999" },
        { key: "internal.queue.paused", value: "true" },
      ],
    });
    await prisma.generatedRuleset.create({
      data: {
        topic: "Backup Topic",
        tvdbId: 424242,
        showName: "Backup Show",
        germanName: "Backup Show DE",
        matchingStrategy: "SeasonAndEpisodeNumber",
        filters: "[]",
        episodeRegex: "(\\d+)",
        seasonRegex: "(\\d+)",
        titleRegexRules: "[]",
      },
    });

    const { GET: exportConfig } = await import("../../src/app/api/settings/export/route");
    const { POST: importConfig } = await import("../../src/app/api/settings/import/route");

    const exportRes = await exportConfig();
    expect(exportRes.status).toBe(200);
    const exportedText = await exportRes.text();
    expect(exportedText).not.toContain("legacy-db-tvdb-secret-999");
    expect(exportedText).not.toContain("internal.queue.paused");
    expect(exportedText).not.toContain(apiKeySecret);
    const exportedJson = JSON.parse(exportedText);
    expect(exportedJson.schema).toBe("pingufunk_config_v1");
    expect(exportedJson.settings["download.categories"]).toBe("tv-mediathek,dokus");
    expect(exportedJson.rulesets).toHaveLength(1);
    expect(
      exportedJson.youtube?.channels.some(
        (c: { id: string }) => c.id === "UC1234567890123456789012"
      )
    ).toBe(true);

    // Reset settings, rulesets & youtube, then run dryRun (0 DB writes) and real atomic import.
    await prisma.generatedRuleset.deleteMany();
    await prisma.config.deleteMany();
    clearCache2();

    const dryRunRes = await importConfig(
      new NextRequest("http://localhost/api/settings/import?dryRun=1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: exportedText,
      })
    );
    expect(dryRunRes.status).toBe(200);
    const dryRunData = await dryRunRes.json();
    expect(dryRunData.dryRun).toBe(true);
    expect(dryRunData.diff.rulesetsAdded).toBe(1);
    expect(dryRunData.diff.youtubeChanged).toBe(true);
    expect(await prisma.config.count()).toBe(0);
    expect(await prisma.generatedRuleset.count()).toBe(0);

    // Invalid payload (one bad setting mixed with valid ones) is rejected with 0 writes.
    const badBackup = structuredClone(exportedJson);
    badBackup.settings["matching.movie.tolerancePercent"] = "999";
    const badImportRes = await importConfig(
      new NextRequest("http://localhost/api/settings/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(badBackup),
      })
    );
    expect(badImportRes.status).toBe(400);
    expect(await prisma.config.count()).toBe(0);
    expect(await prisma.generatedRuleset.count()).toBe(0);

    // Maintenance mode returns 503 on real import (while dryRun stays 200).
    process.env.PINGUFUNK_WRITES_ENABLED = "0";
    const maintImport = await importConfig(
      new NextRequest("http://localhost/api/settings/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: exportedText,
      })
    );
    expect(maintImport.status).toBe(503);
    process.env.PINGUFUNK_WRITES_ENABLED = "1";

    // provider.youtube.enabled="true" with youtube: null fails 400 when DB has no persisted registry.
    const ytWithoutRegistry = structuredClone(exportedJson);
    ytWithoutRegistry.settings["provider.youtube.enabled"] = "true";
    ytWithoutRegistry.youtube = null;
    const missingYtRes = await importConfig(
      new NextRequest("http://localhost/api/settings/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(ytWithoutRegistry),
      })
    );
    expect(missingYtRes.status).toBe(400);

    // Real atomic import restores settings, rulesets, and valid wrapped YouTube registry.
    const realImport = await importConfig(
      new NextRequest("http://localhost/api/settings/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: exportedText,
      })
    );
    expect(realImport.status).toBe(200);
    expect((await prisma.config.findUnique({ where: { key: "download.categories" } }))?.value).toBe(
      "tv-mediathek,dokus"
    );
    expect(await prisma.generatedRuleset.count({ where: { tvdbId: 424242 } })).toBe(1);

    // Restored YouTube registry must be readable by loadRegistry() AND GET /api/youtube/catalogue (no 503 corruption).
    const restoredYt = await loadRegistry();
    expect(restoredYt.enabled).toBe(true);
    expect(restoredYt.registry.channels.some((c) => c.id === "UC1234567890123456789012")).toBe(
      true
    );
    const ytApiRes = await getYoutubeCatalogue(
      new NextRequest("http://localhost/api/youtube/catalogue")
    );
    expect(ytApiRes.status).toBe(200);

    // Re-running dryRun against identical state reports youtubeChanged=false.
    const idempotentDryRun = await importConfig(
      new NextRequest("http://localhost/api/settings/import?dryRun=1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: exportedText,
      })
    );
    expect(idempotentDryRun.status).toBe(200);
    expect((await idempotentDryRun.json()).diff.youtubeChanged).toBe(false);

    // Now that a valid wrapped registry is persisted in DB, provider.youtube.enabled="true" + youtube:null succeeds.
    const ytReusePersisted = await importConfig(
      new NextRequest("http://localhost/api/settings/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(ytWithoutRegistry),
      })
    );
    expect(ytReusePersisted.status).toBe(200);

    // Seed-merge cardinality overflow (>64 channels after merging bundled presets) fails 400 on dryRun AND commit.
    const overflowChannels = Array.from({ length: 64 }, (_, i) => ({
      id: `UC${String(i).padStart(22, "0")}`,
      name: `Custom Channel ${i}`,
      enabled: true,
    }));
    const overflowBackup = structuredClone(exportedJson);
    overflowBackup.youtube = {
      version: 1,
      channels: overflowChannels,
      programMappings: [],
    };
    const overflowDryRun = await importConfig(
      new NextRequest("http://localhost/api/settings/import?dryRun=1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(overflowBackup),
      })
    );
    expect(overflowDryRun.status).toBe(400);

    // --- E3.3: Match-Explainer (strict 0-write dry-run under PINGUFUNK_WRITES_ENABLED=0) ---
    await prisma.arrMovie.create({
      data: {
        tmdbId: 888999,
        radarrId: 12,
        title: "Diagnose Film",
        originalTitle: "Diagnose Film",
        aliasesJson: "[]",
        year: 2024,
        runtimeMinutes: 90,
        monitored: true,
        hasFile: false,
      },
    });
    const { saveStoredEnrichment } = await import("../../src/sources/enrichment-store");
    await saveStoredEnrichment("https://cdn.example/diagnose-ok-hd.mp4", {
      sourceModule: "ard",
      audioLanguage: "de",
      originalVersion: false,
      audioDescription: false,
      signLanguage: false,
      clearSpeech: false,
      status: "ok",
      width: 1920,
      height: 1080,
    });
    await saveStoredEnrichment("https://cdn.example/diagnose-ad.mp4", {
      sourceModule: "ard",
      audioLanguage: "de",
      originalVersion: false,
      audioDescription: true,
      signLanguage: false,
      clearSpeech: false,
      status: "ok",
    });
    const { explainMatch } = await import("../../src/matching/explain");
    process.env.PINGUFUNK_WRITES_ENABLED = "0";
    const explained = await explainMatch(
      { kind: "movie", tmdbId: 888999 },
      {
        store: {
          backend: provider,
          status: async () => ({
            backend: provider,
            itemCount: 3,
            lastFullSyncAt: null,
            lastDiffSyncAt: null,
            fullEtag: null,
            fullLastModified: null,
            diffEtag: null,
            diffLastModified: null,
            lastError: null,
            updatedAt: null,
          }),
          search: async () => [
            {
              id: "cand-ok",
              channel: "ARD",
              topic: "Film",
              title: "Diagnose Film (2024)",
              description: "",
              duration: 5400,
              size: 1_000_000_000,
              broadcastAt: 1_700_000_000,
              catalogueUpdatedAt: 1_799_000_000,
              urlVideo: "https://cdn.example/diagnose-ok.mp4",
              urlVideoLow: "",
              urlVideoHd: "https://cdn.example/diagnose-ok-hd.mp4",
              urlSubtitle: "",
              urlWebsite: "https://www.ardmediathek.de/video/diagnose-ok",
              isNew: false,
            },
            {
              id: "cand-short",
              channel: "ARD",
              topic: "Film",
              title: "Diagnose Film (2024)",
              description: "",
              duration: 1800,
              size: 300_000_000,
              broadcastAt: 1_700_000_000,
              catalogueUpdatedAt: 1_799_000_000,
              urlVideo: "https://cdn.example/diagnose-short.mp4",
              urlVideoLow: "",
              urlVideoHd: "",
              urlSubtitle: "",
              urlWebsite: "https://www.ardmediathek.de/video/diagnose-short",
              isNew: false,
            },
            {
              id: "cand-ad",
              channel: "ARD",
              topic: "Film",
              title: "Diagnose Film (Audiodeskription) (2024)",
              description: "",
              duration: 5400,
              size: 1_000_000_000,
              broadcastAt: 1_700_000_000,
              catalogueUpdatedAt: 1_799_000_000,
              urlVideo: "https://cdn.example/diagnose-ad.mp4",
              urlVideoLow: "",
              urlVideoHd: "",
              urlSubtitle: "",
              urlWebsite: "https://www.ardmediathek.de/video/diagnose-ad",
              isNew: false,
            },
          ],
          recent: async () => [],
          findDownloadMetadataByVideoUrl: async () => null,
          findSubtitleUrlByVideoUrl: async () => null,
          replaceAll: async () => ({ itemCount: 0, durationMs: 0 }),
          applyDiff: async () => ({ upsertedCount: 0, itemCount: 0, durationMs: 0 }),
          touchSyncTimestamp: async () => {},
          recordSyncError: async () => {},
          close: async () => {},
        },
      }
    );
    expect(explained.target.found).toBe(true);
    expect(explained.matchedCount).toBe(1);
    expect(explained.rejectedCount).toBe(2);
    expect(explained.candidates.find((c) => c.durationSeconds === 1800)?.rejectionStage).toBe(
      "matching"
    );
    expect(
      explained.candidates.find((c) => c.title.includes("Audiodeskription"))?.rejectionStage
    ).toBe("language_policy");
    // Preview release title never duplicates GERMAN.GERMAN and exposes real broadcastAt.
    const matchedExplain = explained.candidates.find((c) => c.verdict === "matched");
    expect(matchedExplain?.releaseTitle).toContain(".GERMAN.");
    expect(matchedExplain?.releaseTitle).not.toContain("GERMAN.GERMAN");
    expect(matchedExplain?.broadcastAt).toBe(1_700_000_000);

    // Match-explain HTTP route accepts year-based seasons like 2026 (e.g. Tatort S2026E28).
    const { POST: matchExplainPost } =
      await import("../../src/app/api/diagnostics/match-explain/route");
    const yearSeasonRes = await matchExplainPost(
      new NextRequest("http://localhost/api/diagnostics/match-explain", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost" },
        body: JSON.stringify({ kind: "series", tvdbId: 83214, season: 2026, episode: 28 }),
      })
    );
    expect(yearSeasonRes.status).toBe(200);
    process.env.PINGUFUNK_WRITES_ENABLED = "1";

    // --- E3.3: Connection test route (reachable, 401 auth error, CredentialConfigurationError) ---
    const { POST: testConn } = await import("../../src/app/api/settings/test-connection/route");
    const originalFetch = globalThis.fetch;
    try {
      // Legacy non-JWT TMDB v3 key must be rejected just like `src/metadata/tmdb/client.ts`.
      process.env.PINGUFUNK_TMDB_READ_TOKEN = "legacy-v3-tmdb-key-xyz";
      const legacyTmdb = await (
        await testConn(
          new NextRequest("http://localhost/api/settings/test-connection", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ target: "tmdb" }),
          })
        )
      ).json();
      expect(legacyTmdb.ok).toBe(false);
      expect(legacyTmdb.detail).toContain("Bearer-JWT");

      process.env.PINGUFUNK_TMDB_READ_TOKEN = "eyJ-secret-tmdb-token-xyz";
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ images: {} }), { status: 200 })) as typeof fetch;
      const okConn = await testConn(
        new NextRequest("http://localhost/api/settings/test-connection", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ target: "tmdb" }),
        })
      );
      const okConnData = await okConn.json();
      expect(okConn.status).toBe(200);
      expect(okConnData.ok).toBe(true);
      expect(JSON.stringify(okConnData)).not.toContain("eyJ-secret-tmdb-token-xyz");

      globalThis.fetch = (async () =>
        new Response("Unauthorized", { status: 401 })) as typeof fetch;
      const authErr = await (
        await testConn(
          new NextRequest("http://localhost/api/settings/test-connection", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ target: "tmdb" }),
          })
        )
      ).json();
      expect(authErr.ok).toBe(false);
      expect(authErr.detail).toContain("401");

      // Conflicting direct + _FILE -> CredentialConfigurationError fail-closed without secret leak.
      process.env.PINGUFUNK_TMDB_READ_TOKEN_FILE = "/nonexistent/tmdb.secret";
      const badCredRes = await testConn(
        new NextRequest("http://localhost/api/settings/test-connection", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ target: "tmdb" }),
        })
      );
      const badCredText = await badCredRes.text();
      expect(JSON.parse(badCredText).ok).toBe(false);
      expect(badCredText).not.toContain("tmdb.secret");
      expect(badCredText).not.toContain("eyJ-secret-tmdb-token-xyz");
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.PINGUFUNK_TMDB_READ_TOKEN;
      delete process.env.PINGUFUNK_TMDB_READ_TOKEN_FILE;
    }

    // --- E5.1: CSRF origin guard on mutating routes + optional Web-UI auth flow ---
    const { DELETE: clearCache } = await import("../../src/app/api/cache/route");
    const crossSiteSettings = await POST(
      new NextRequest("http://localhost:3000/api/settings", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "https://evil.example",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ key: "matching.strategy", value: "strict" }),
      })
    );
    expect(crossSiteSettings.status).toBe(403);

    const crossSiteCache = await clearCache(
      new NextRequest("http://localhost:3000/api/cache", {
        method: "DELETE",
        headers: {
          Host: "localhost:3000",
          "Sec-Fetch-Site": "cross-site",
        },
      })
    );
    expect(crossSiteCache.status).toBe(403);

    const sameOriginCache = await clearCache(
      new NextRequest("http://localhost:3000/api/cache", {
        method: "DELETE",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Sec-Fetch-Site": "same-origin",
        },
      })
    );
    expect(sameOriginCache.status).toBe(200);

    const { POST: authLogin } = await import("../../src/app/api/auth/login/route");
    const { POST: authLogout } = await import("../../src/app/api/auth/logout/route");
    const { GET: authSession } = await import("../../src/app/api/auth/session/route");
    const { resetLoginRateLimitsForTest, UI_SESSION_COOKIE_NAME } =
      await import("../../src/lib/ui-auth");
    const { writeFile, mkdtemp, rm } = await import("node:fs/promises");
    const authDir = await mkdtemp(path.join(tmpdir(), "pf-e51-auth-"));
    try {
      const passFile = path.join(authDir, "ui-pass.secret");
      await writeFile(passFile, "e51-integration-secret", "utf8");
      process.env.PINGUFUNK_UI_PASSWORD_FILE = passFile;

      const settingsWithAuthHeader = await GET(
        new NextRequest("http://localhost:3000/api/settings")
      );
      expect(settingsWithAuthHeader.headers.get("X-Pingufunk-Ui-Auth-Status")).toBe("present");

      const badLogin = await authLogin(
        new NextRequest("http://localhost:3000/api/auth/login", {
          method: "POST",
          headers: {
            Host: "localhost:3000",
            Origin: "http://localhost:3000",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ password: "wrong-password" }),
        })
      );
      expect(badLogin.status).toBe(401);

      const goodLogin = await authLogin(
        new NextRequest("http://localhost:3000/api/auth/login", {
          method: "POST",
          headers: {
            Host: "localhost:3000",
            Origin: "http://localhost:3000",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ password: "e51-integration-secret" }),
        })
      );
      expect(goodLogin.status).toBe(200);
      const setCookie = goodLogin.headers.get("set-cookie") ?? "";
      expect(setCookie).toContain(`${UI_SESSION_COOKIE_NAME}=`);
      expect(setCookie.toLowerCase()).toContain("httponly");
      const cookiePair = setCookie.split(";")[0];

      const authedSession = await authSession(
        new NextRequest("http://localhost:3000/api/auth/session", {
          headers: { Cookie: cookiePair },
        })
      );
      expect(await authedSession.json()).toMatchObject({
        enabled: true,
        authenticated: true,
        status: "present",
      });

      const logoutRes = await authLogout(
        new NextRequest("http://localhost:3000/api/auth/logout", {
          method: "POST",
          headers: { Host: "localhost:3000", Origin: "http://localhost:3000" },
        })
      );
      expect(logoutRes.status).toBe(200);
      expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");
    } finally {
      delete process.env.PINGUFUNK_UI_PASSWORD_FILE;
      delete process.env.PINGUFUNK_UI_PASSWORD;
      resetLoginRateLimitsForTest();
      await rm(authDir, { recursive: true, force: true });
    }

    // --- E5.2: Notification settings, deduplicated expiry alerts & non-blocking failure webhooks ---
    const { notifyDownloadFailed, notifyExpiringSoonItems } =
      await import("../../src/lib/notifications");
    const { POST: testNotificationRoute } =
      await import("../../src/app/api/notifications/test/route");
    const httpMod = await import("node:http");
    const receivedWebhooks: Array<{
      headers: Record<string, string | string[] | undefined>;
      body: string;
    }> = [];
    const webhookServer = httpMod.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        receivedWebhooks.push({
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => webhookServer.listen(0, "127.0.0.1", resolve));
    const webhookAddr = webhookServer.address();
    const webhookPort = typeof webhookAddr === "object" && webhookAddr ? webhookAddr.port : 0;
    try {
      process.env.PINGUFUNK_WEBHOOK_URL = `http://127.0.0.1:${webhookPort}/notify`;
      process.env.PINGUFUNK_WEBHOOK_TOKEN = "e52-token-secret";

      const saveNotifSettings = await POST(
        new NextRequest("http://localhost:3000/api/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            "notifications.format": "gotify",
            "notifications.onDownloadFailed": "true",
            "notifications.onExpiringSoon": "true",
            "notifications.expiringDays": "5",
          }),
        })
      );
      expect(saveNotifSettings.status).toBe(200);

      const testWebhookRes = await testNotificationRoute(
        new NextRequest("http://localhost:3000/api/notifications/test", {
          method: "POST",
          headers: { Host: "localhost:3000", Origin: "http://localhost:3000" },
        })
      );
      expect(testWebhookRes.status).toBe(200);
      expect(receivedWebhooks).toHaveLength(1);
      expect(receivedWebhooks[0].headers["x-gotify-key"]).toBe("e52-token-secret");

      // Expiry deduplication across two runs persisted in Config["internal.notifications.sent"].
      const expiringItem = {
        dedupKey: "movie:888999",
        title: "Diagnose Film",
        mediaType: "movie" as const,
        availableUntil: "2026-12-10T12:00:00.000Z",
        remainingDays: 2,
      };
      const firstRun = await notifyExpiringSoonItems([expiringItem]);
      const secondRun = await notifyExpiringSoonItems([expiringItem]);
      expect(firstRun).toEqual({ sentCount: 1, skippedDuplicates: 0 });
      expect(secondRun).toEqual({ sentCount: 0, skippedDuplicates: 1 });
      expect(receivedWebhooks).toHaveLength(2);

      // Deduplication state must stay hidden from /api/settings.
      const settingsPayload = await (
        await GET(new NextRequest("http://localhost:3000/api/settings"))
      ).json();
      expect(settingsPayload["internal.notifications.sent"]).toBeUndefined();

      // Failed webhook delivery must never throw or disrupt download worker persistence.
      const failedDelivery = await notifyDownloadFailed(
        { title: "Fehlgeschlagene Folge", category: "sonarr", error: "HTTP 503" },
        async () => new Response("Unavailable", { status: 503 })
      );
      expect(failedDelivery).toBe(false);
    } finally {
      delete process.env.PINGUFUNK_WEBHOOK_URL;
      delete process.env.PINGUFUNK_WEBHOOK_TOKEN;
      await new Promise<void>((resolve) => webhookServer.close(() => resolve()));
    }

    // --- F2.3: Hardened /api/rulesets CRUD + zero-write /api/rulesets/test dry-run ---
    const {
      GET: getRulesetsRoute,
      POST: postRulesetsRoute,
      DELETE: deleteRulesetsRoute,
    } = await import("../../src/app/api/rulesets/route");
    const { POST: testRulesetRoute } = await import("../../src/app/api/rulesets/test/route");
    const { getCatalogueStore, resetCatalogueStore } = await import("@/catalogue/store");

    await getCatalogueStore().replaceAll(
      [
        {
          id: "rs-test-1",
          channel: "ARD",
          topic: "Krimi Test",
          title: "Krimi Test S02E05 - Der Fall",
          description: "",
          duration: 2700,
          size: 500_000_000,
          broadcastAt: 1_760_000_000,
          catalogueUpdatedAt: 1_760_000_000,
          urlWebsite: "https://www.ardmediathek.de/video/test1",
          urlVideo: "https://cdn.example.invalid/ard/krimi-1.mp4",
          urlVideoHd: "",
          urlVideoLow: "",
          urlSubtitle: "",
          isNew: true,
        },
        {
          id: "rs-test-2",
          channel: "ZDF",
          topic: "Krimi Test",
          title: "Krimi Test Trailer",
          description: "",
          duration: 90,
          size: 10_000_000,
          broadcastAt: 1_760_000_000,
          catalogueUpdatedAt: 1_760_000_000,
          urlWebsite: "https://www.zdf.de/video/test2",
          urlVideo: "https://cdn.example.invalid/zdf/krimi-2.mp4",
          urlVideoHd: "",
          urlVideoLow: "",
          urlSubtitle: "",
          isNew: true,
        },
      ],
      { syncedAt: new Date("2026-10-08T10:00:00Z") }
    );

    const makeRulesetReq = (
      url: string,
      method: string,
      body?: unknown,
      origin = "http://localhost:3000"
    ) =>
      new NextRequest(url, {
        method,
        headers: {
          Host: "localhost:3000",
          Origin: origin,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    // Reject broken regex, ReDoS nested quantifier, invalid strategy, and CSRF cross-origin
    expect(
      (
        await postRulesetsRoute(
          makeRulesetReq("http://localhost:3000/api/rulesets", "POST", {
            topic: "Krimi Test",
            tvdbId: 777111,
            showName: "Krimi Test",
            matchingStrategy: "SeasonAndEpisodeNumber",
            seasonRegex: "(unclosed",
            episodeRegex: "E(\\d+)",
          })
        )
      ).status
    ).toBe(400);
    expect(
      (
        await postRulesetsRoute(
          makeRulesetReq("http://localhost:3000/api/rulesets", "POST", {
            topic: "Krimi Test",
            tvdbId: 777111,
            showName: "Krimi Test",
            matchingStrategy: "SeasonAndEpisodeNumber",
            seasonRegex: "(a+)+",
            episodeRegex: "E(\\d+)",
          })
        )
      ).status
    ).toBe(400);
    expect(
      (
        await postRulesetsRoute(
          makeRulesetReq("http://localhost:3000/api/rulesets", "POST", {
            topic: "Krimi Test",
            tvdbId: 777111,
            showName: "Krimi Test",
            matchingStrategy: "InvalidStrategy",
          })
        )
      ).status
    ).toBe(400);
    expect(
      (
        await postRulesetsRoute(
          makeRulesetReq(
            "http://localhost:3000/api/rulesets",
            "POST",
            {
              topic: "Krimi Test",
              tvdbId: 777111,
              showName: "Krimi Test",
              matchingStrategy: "SeasonAndEpisodeNumber",
            },
            "https://evil.example"
          )
        )
      ).status
    ).toBe(403);

    // Create -> 201, duplicate (tvdbId, topic) -> 409, unknown id -> 404
    const createRes = await postRulesetsRoute(
      makeRulesetReq("http://localhost:3000/api/rulesets", "POST", {
        topic: "Krimi Test",
        tvdbId: 777111,
        showName: "Krimi Test",
        germanName: "Krimi Test DE",
        matchingStrategy: "SeasonAndEpisodeNumber",
        seasonRegex: "S(\\d+)",
        episodeRegex: "E(\\d+)",
        filters: [{ attribute: "duration", type: "GreaterThan", value: 10 }],
        titleRegexRules: [],
      })
    );
    expect(createRes.status).toBe(201);
    const createdRuleset = (await createRes.json()) as { id: string; matchingStrategy: string };

    const dupRes = await postRulesetsRoute(
      makeRulesetReq("http://localhost:3000/api/rulesets", "POST", {
        topic: "Krimi Test",
        tvdbId: 777111,
        showName: "Krimi Test",
        matchingStrategy: "SeasonAndEpisodeNumber",
      })
    );
    expect(dupRes.status).toBe(409);

    const missingUpdateRes = await postRulesetsRoute(
      makeRulesetReq("http://localhost:3000/api/rulesets", "POST", {
        id: "non-existent-ruleset-id",
        topic: "Krimi Test",
        tvdbId: 777111,
        showName: "Krimi Test",
        matchingStrategy: "ByAbsoluteEpisodeNumber",
        episodeRegex: "E(\\d+)",
      })
    );
    expect(missingUpdateRes.status).toBe(404);

    // Update to ByAbsoluteEpisodeNumber -> 200
    const updateRes = await postRulesetsRoute(
      makeRulesetReq("http://localhost:3000/api/rulesets", "POST", {
        id: createdRuleset.id,
        topic: "Krimi Test",
        tvdbId: 777111,
        showName: "Krimi Test",
        matchingStrategy: "ByAbsoluteEpisodeNumber",
        episodeRegex: "E(\\d+)",
        filters: [{ attribute: "duration", type: "GreaterThan", value: 10 }],
      })
    );
    expect(updateRes.status).toBe(200);
    const listed = (await (await getRulesetsRoute()).json()) as Array<{
      id: string;
      matchingStrategy: string;
    }>;
    expect(listed.find((r) => r.id === createdRuleset.id)?.matchingStrategy).toBe(
      "ByAbsoluteEpisodeNumber"
    );

    // Maintenance mode: POST/DELETE rulesets -> 503, while POST /api/rulesets/test STILL runs (0 writes!)
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    expect(
      (
        await postRulesetsRoute(
          makeRulesetReq("http://localhost:3000/api/rulesets", "POST", {
            topic: "Maint",
            tvdbId: 777112,
            showName: "Maint",
            matchingStrategy: "ItemTitleExact",
          })
        )
      ).status
    ).toBe(503);
    expect(
      (
        await deleteRulesetsRoute(
          makeRulesetReq(
            `http://localhost:3000/api/rulesets?id=${encodeURIComponent(createdRuleset.id)}`,
            "DELETE"
          )
        )
      ).status
    ).toBe(503);

    const rulesetDryRunRes = await testRulesetRoute(
      makeRulesetReq("http://localhost:3000/api/rulesets/test", "POST", {
        topic: "Krimi Test",
        matchingStrategy: "SeasonAndEpisodeNumber",
        seasonRegex: "S(\\d+)",
        episodeRegex: "E(\\d+)",
        filters: [{ attribute: "duration", type: "GreaterThan", value: 10 }],
        titleRegexRules: [],
      })
    );
    expect(rulesetDryRunRes.status).toBe(200);
    const rulesetDryRunBody = (await rulesetDryRunRes.json()) as {
      totalEvaluated: number;
      matchedCount: number;
      rejectedCount: number;
      candidates: Array<{ matched: boolean; season: number | null; episode: number | null }>;
    };
    expect(rulesetDryRunBody.totalEvaluated).toBe(2);
    expect(rulesetDryRunBody.matchedCount).toBe(1);
    expect(rulesetDryRunBody.rejectedCount).toBe(1);
    expect(rulesetDryRunBody.candidates.find((c) => c.matched)).toMatchObject({
      season: 2,
      episode: 5,
    });

    // Re-enable writes -> delete created ruleset -> 200, second delete -> 404
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    expect(
      (
        await deleteRulesetsRoute(
          makeRulesetReq(
            `http://localhost:3000/api/rulesets?id=${encodeURIComponent(createdRuleset.id)}`,
            "DELETE"
          )
        )
      ).status
    ).toBe(200);
    expect(
      (
        await deleteRulesetsRoute(
          makeRulesetReq(
            `http://localhost:3000/api/rulesets?id=${encodeURIComponent(createdRuleset.id)}`,
            "DELETE"
          )
        )
      ).status
    ).toBe(404);
    await resetCatalogueStore();

    // --- F3.1: History retention settings validation + config-backup export/import roundtrip ---
    // P4.1a: Removed download.enableHLS is rejected on POST (400), while a legacy DB row leaves GET intact.
    await prisma.config.upsert({
      where: { key: "download.enableHLS" },
      create: { key: "download.enableHLS", value: "false" },
      update: { value: "false" },
    });
    const legacyHlsGet = await GET(new NextRequest("http://localhost:3000/api/settings"));
    expect(legacyHlsGet.status).toBe(200);
    const rejectedHlsPost = await POST(
      new NextRequest("http://localhost:3000/api/settings", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ "download.enableHLS": "true" }),
      })
    );
    expect(rejectedHlsPost.status).toBe(400);
    await prisma.config.deleteMany({ where: { key: "download.enableHLS" } });

    const invalidRetentionRes = await POST(
      new NextRequest("http://localhost:3000/api/settings", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ "download.historyRetentionDays": "366" }),
      })
    );
    expect(invalidRetentionRes.status).toBe(400);

    const invalidMaxEntriesRes = await POST(
      new NextRequest("http://localhost:3000/api/settings", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ "download.historyMaxEntries": "10001" }),
      })
    );
    expect(invalidMaxEntriesRes.status).toBe(400);

    const saveRetentionRes = await POST(
      new NextRequest("http://localhost:3000/api/settings", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          "download.historyRetentionDays": "14",
          "download.historyMaxEntries": "250",
        }),
      })
    );
    expect(saveRetentionRes.status).toBe(200);

    const { GET: exportSettingsRoute } = await import("../../src/app/api/settings/export/route");
    const { POST: importSettingsRoute } = await import("../../src/app/api/settings/import/route");
    const exportedBackup = await (await exportSettingsRoute()).json();
    expect(exportedBackup.settings["download.historyRetentionDays"]).toBe("14");
    expect(exportedBackup.settings["download.historyMaxEntries"]).toBe("250");

    // Mutate to different values, then restore via config-backup import and confirm readback.
    await POST(
      new NextRequest("http://localhost:3000/api/settings", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          "download.historyRetentionDays": "0",
          "download.historyMaxEntries": "0",
        }),
      })
    );
    const restoreRes = await importSettingsRoute(
      new NextRequest("http://localhost:3000/api/settings/import", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(exportedBackup),
      })
    );
    expect(restoreRes.status).toBe(200);
    const restoredSettings = await (
      await GET(new NextRequest("http://localhost:3000/api/settings"))
    ).json();
    expect(restoredSettings["download.historyRetentionDays"]).toBe("14");
    expect(restoredSettings["download.historyMaxEntries"]).toBe("250");

    // Reject config-backup import containing ReDoS regexes in rulesets before touching DB.
    const unsafeImportRes = await importSettingsRoute(
      new NextRequest("http://localhost:3000/api/settings/import", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ...exportedBackup,
          rulesets: [
            {
              topic: "UnsafeRegexTopic",
              tvdbId: 999999,
              showName: "Unsafe",
              germanName: null,
              matchingStrategy: "SeasonAndEpisodeNumber",
              filters: "[]",
              episodeRegex: "((a|aa))+",
              seasonRegex: "(\\d+)",
              titleRegexRules: "[]",
            },
          ],
        }),
      })
    );
    expect(unsafeImportRes.status).toBe(400);

    // Welle 1 P5: mode=invalid -> 400; mode=replace removes missing writable settings & rulesets
    // while strictly preserving internal.* state rows.
    const invalidModeRes = await importSettingsRoute(
      new NextRequest("http://localhost:3000/api/settings/import?mode=overwrite", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(exportedBackup),
      })
    );
    expect(invalidModeRes.status).toBe(400);

    await prisma.config.upsert({
      where: { key: "internal.p5.sentinel" },
      create: { key: "internal.p5.sentinel", value: "keep-me" },
      update: { value: "keep-me" },
    });
    await prisma.generatedRuleset.upsert({
      where: { tvdbId_topic: { tvdbId: 777771, topic: "P5StaleRule" } },
      create: {
        tvdbId: 777771,
        topic: "P5StaleRule",
        showName: "P5StaleRule",
        germanName: null,
        matchingStrategy: "ItemTitleExact",
        filters: "[]",
        episodeRegex: "",
        seasonRegex: "",
        titleRegexRules: "[]",
      },
      update: {},
    });

    const replacePayload = {
      schema: "pingufunk_config_v1",
      exportedAt: "2026-12-05T12:00:00.000Z",
      settings: {
        "download.historyRetentionDays": "7",
      },
      rulesets: [],
      youtube: null,
    };
    const dryReplaceRes = await importSettingsRoute(
      new NextRequest("http://localhost:3000/api/settings/import?dryRun=1&mode=replace", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(replacePayload),
      })
    );
    expect(dryReplaceRes.status).toBe(200);
    const dryReplaceBody = await dryReplaceRes.json();
    expect(dryReplaceBody.mode).toBe("replace");
    expect(dryReplaceBody.diff.settingsReset).toContain("download.historyMaxEntries");
    expect(dryReplaceBody.diff.settingsReset).not.toContain("internal.p5.sentinel");
    expect(dryReplaceBody.diff.rulesetsDeleted).toBeGreaterThanOrEqual(1);

    const commitReplaceRes = await importSettingsRoute(
      new NextRequest("http://localhost:3000/api/settings/import?mode=replace", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(replacePayload),
      })
    );
    expect(commitReplaceRes.status).toBe(200);
    expect(
      await prisma.config.findUnique({ where: { key: "internal.p5.sentinel" } })
    ).toMatchObject({ value: "keep-me" });
    expect(
      await prisma.config.findUnique({ where: { key: "download.historyMaxEntries" } })
    ).toBeNull();
    expect(
      await prisma.generatedRuleset.findUnique({
        where: { tvdbId_topic: { tvdbId: 777771, topic: "P5StaleRule" } },
      })
    ).toBeNull();
    await prisma.config.deleteMany({ where: { key: "internal.p5.sentinel" } });

    // --- F3.4: Repeated sync failure escalation (>= 3 consecutive, daily dedup, reset, redaction) ---
    await POST(
      new NextRequest("http://localhost:3000/api/settings", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          "notifications.format": "generic",
          "notifications.onSyncFailed": "true",
        }),
      })
    );

    const { syncLocalCatalogue, resetCatalogueSyncFailureCounter } =
      await import("../../src/catalogue/sync");
    const { notifySyncFailure } = await import("../../src/lib/notifications");
    const { syncArrInventory, resetInventorySyncFailureCounters } =
      await import("../../src/inventory/sync");

    const capturedWebhooks: Array<{ url: string; body: string }> = [];
    const origFetchF34 = globalThis.fetch;
    try {
      process.env.PINGUFUNK_WEBHOOK_URL = "http://127.0.0.1:19999/sync-hook";
      process.env.PINGUFUNK_WEBHOOK_TOKEN = "sync-webhook-secret";
      await prisma.config.deleteMany({ where: { key: "internal.notifications.sent" } });
      resetCatalogueSyncFailureCounter();
      resetInventorySyncFailureCounters();

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const target = typeof input === "string" ? input : input.toString();
        if (target === "http://127.0.0.1:19999/sync-hook") {
          capturedWebhooks.push({ url: target, body: String(init?.body ?? "") });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response("Upstream down", { status: 503 });
      }) as typeof fetch;

      const stubStore = {
        backend: provider,
        replaceAll: async () => ({ itemCount: 0, durationMs: 0 }),
        applyDiff: async () => ({ upsertedCount: 0, itemCount: 0, durationMs: 0 }),
        touchSyncTimestamp: async () => {},
        recordSyncError: async () => {},
        search: async () => [],
        recent: async () => [],
        findDownloadMetadataByVideoUrl: async () => null,
        findSubtitleUrlByVideoUrl: async () => null,
        status: async () => ({
          backend: provider,
          itemCount: 10,
          lastFullSyncAt: new Date().toISOString(),
          lastDiffSyncAt: null,
          fullEtag: null,
          fullLastModified: null,
          diffEtag: null,
          diffLastModified: null,
          lastError: null,
          updatedAt: null,
        }),
        close: async () => {},
      };
      const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
      const failingFetch = (async () =>
        new Response("Mirror failure at https://internal.host:8989/api?apikey=SECRET123", {
          status: 502,
        })) as typeof fetch;

      // (a) 1st and 2nd transient catalogue failures emit 0 webhooks.
      await expect(
        syncLocalCatalogue({ store: stubStore, fetchImpl: failingFetch, lookupHost: publicLookup })
      ).rejects.toThrow();
      await expect(
        syncLocalCatalogue({ store: stubStore, fetchImpl: failingFetch, lookupHost: publicLookup })
      ).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 50));
      expect(capturedWebhooks).toHaveLength(0);

      // (b) 3rd consecutive failure fires exactly 1 redacted sync.failed webhook; 4th & 5th same-day deduplicate.
      await expect(
        syncLocalCatalogue({ store: stubStore, fetchImpl: failingFetch, lookupHost: publicLookup })
      ).rejects.toThrow();
      await vi.waitFor(() => expect(capturedWebhooks).toHaveLength(1), { timeout: 2000 });

      const firstWebhook = JSON.parse(capturedWebhooks[0].body) as {
        event: string;
        details: { source: string; consecutiveFailures: number; error: string };
      };
      expect(firstWebhook.event).toBe("sync.failed");
      expect(firstWebhook.details.source).toBe("catalogue");
      expect(firstWebhook.details.consecutiveFailures).toBe(3);
      expect(capturedWebhooks[0].body).not.toContain("SECRET123");
      expect(capturedWebhooks[0].body).not.toContain("internal.host");

      await expect(
        syncLocalCatalogue({ store: stubStore, fetchImpl: failingFetch, lookupHost: publicLookup })
      ).rejects.toThrow();
      await expect(
        syncLocalCatalogue({ store: stubStore, fetchImpl: failingFetch, lookupHost: publicLookup })
      ).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 80));
      expect(capturedWebhooks).toHaveLength(1);

      // (c) Successful sync (304) resets counter to 0; next 2 failures emit 0 webhooks even if dedup cleared.
      const ok304Fetch = (async () => new Response(null, { status: 304 })) as typeof fetch;
      await syncLocalCatalogue({
        store: stubStore,
        fetchImpl: ok304Fetch,
        lookupHost: publicLookup,
      });
      await prisma.config.deleteMany({ where: { key: "internal.notifications.sent" } });
      await expect(
        syncLocalCatalogue({ store: stubStore, fetchImpl: failingFetch, lookupHost: publicLookup })
      ).rejects.toThrow();
      await expect(
        syncLocalCatalogue({ store: stubStore, fetchImpl: failingFetch, lookupHost: publicLookup })
      ).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 50));
      expect(capturedWebhooks).toHaveLength(1);

      // Verify Radarr integration failure escalation & reset upon disabling integration.
      await prisma.config.upsert({
        where: { key: "integration.radarr.enabled" },
        create: { key: "integration.radarr.enabled", value: "true" },
        update: { value: "true" },
      });
      await prisma.config.upsert({
        where: { key: "integration.radarr.url" },
        create: { key: "integration.radarr.url", value: "http://127.0.0.1:17878" },
        update: { value: "http://127.0.0.1:17878" },
      });
      process.env.PINGUFUNK_RADARR_API_KEY = "radarr-top-secret-key";
      clearSettingsCache();

      await syncArrInventory();
      await syncArrInventory();
      await new Promise((r) => setTimeout(r, 50));
      expect(capturedWebhooks).toHaveLength(1);

      await syncArrInventory();
      await vi.waitFor(() => expect(capturedWebhooks).toHaveLength(2), { timeout: 2000 });
      expect(capturedWebhooks[1].body).toContain('"source":"radarr"');
      expect(capturedWebhooks[1].body).not.toContain("radarr-top-secret-key");
      expect(capturedWebhooks[1].body).not.toContain("127.0.0.1:17878");

      // Disabling Radarr resets its counter to 0; direct notifySyncFailure redacts URLs too.
      await prisma.config.upsert({
        where: { key: "integration.radarr.enabled" },
        create: { key: "integration.radarr.enabled", value: "false" },
        update: { value: "false" },
      });
      clearSettingsCache();
      await syncArrInventory();
      const nextDaySent = await notifySyncFailure(
        {
          source: "sonarr",
          consecutiveFailures: 3,
          error: "GET https://sonarr.lan/api?apikey=leakme999 failed",
        },
        { nowMs: Date.now() + 86_400_000 }
      );
      expect(nextDaySent).toBe(true);
      expect(capturedWebhooks[2].body).not.toContain("leakme999");
      expect(capturedWebhooks[2].body).not.toContain("sonarr.lan");

      // Concurrent alerts across different sources must both persist without lost-update overwrite
      const dayAfterTomorrow = Date.now() + 2 * 86_400_000;
      const [sonarrConcurrent, radarrConcurrent] = await Promise.all([
        notifySyncFailure(
          { source: "sonarr", consecutiveFailures: 3, error: "Sonarr timeout" },
          { nowMs: dayAfterTomorrow }
        ),
        notifySyncFailure(
          { source: "radarr", consecutiveFailures: 3, error: "Radarr timeout" },
          { nowMs: dayAfterTomorrow }
        ),
      ]);
      expect(sonarrConcurrent).toBe(true);
      expect(radarrConcurrent).toBe(true);
      const sentRow = await prisma.config.findUnique({
        where: { key: "internal.notifications.sent" },
      });
      const sentKeys = Object.keys(JSON.parse(sentRow?.value ?? "{}") as Record<string, number>);
      const dayTag = new Date(dayAfterTomorrow).toISOString().slice(0, 10);
      expect(sentKeys).toContain(`sync.failed:sonarr@${dayTag}`);
      expect(sentKeys).toContain(`sync.failed:radarr@${dayTag}`);
    } finally {
      globalThis.fetch = origFetchF34;
      delete process.env.PINGUFUNK_WEBHOOK_URL;
      delete process.env.PINGUFUNK_WEBHOOK_TOKEN;
      delete process.env.PINGUFUNK_RADARR_API_KEY;
      resetCatalogueSyncFailureCounter();
      resetInventorySyncFailureCounters();
      clearSettingsCache();
    }

    // F4.5: Extended webhook presets (Discord, Telegram & Pushover) via /api/settings and /api/notifications/test
    {
      const http = await import("node:http");
      const settingsRoute = await import("../../src/app/api/settings/route");
      const testWebhookRoute = await import("../../src/app/api/notifications/test/route");
      const { clearSettingsCache } = await import("../../src/lib/settings");

      const captured: Array<{ body: string; contentType: string | undefined }> = [];
      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          captured.push({
            body: Buffer.concat(chunks).toString("utf8"),
            contentType: req.headers["content-type"],
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as { port: number };
      const webhookUrl = `http://127.0.0.1:${port}/api/webhooks/123456/SecretToken`;

      const postSettingsF45 = (body: Record<string, string>) =>
        settingsRoute.POST(
          new NextRequest("http://localhost/api/settings", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          })
        );
      const postWebhookTest = () =>
        testWebhookRoute.POST(
          new NextRequest("http://localhost/api/notifications/test", { method: "POST" })
        );

      try {
        await prisma.config.deleteMany();
        process.env.PINGUFUNK_WEBHOOK_URL = webhookUrl;
        process.env.PINGUFUNK_WEBHOOK_TOKEN = "appToken123456:userKey987654";
        clearSettingsCache();

        const badChat = await postSettingsF45({
          "notifications.format": "telegram",
          "notifications.telegramChatId": "invalid chat!",
        });
        expect(badChat.status).toBe(400);

        expect((await postSettingsF45({ "notifications.format": "discord" })).status).toBe(200);
        const discordRes = await postWebhookTest();
        expect(discordRes.status).toBe(200);
        expect(await discordRes.json()).toMatchObject({ ok: true, format: "discord" });
        expect(JSON.parse(captured[0].body).embeds[0].title).toContain("Pingufunk");

        expect(
          (
            await postSettingsF45({
              "notifications.format": "telegram",
              "notifications.telegramChatId": "",
            })
          ).status
        ).toBe(200);
        const tgFailRes = await postWebhookTest();
        expect(tgFailRes.status).toBe(400);
        expect(captured).toHaveLength(1);

        expect(
          (
            await postSettingsF45({
              "notifications.format": "telegram",
              "notifications.telegramChatId": "-1001234567890",
            })
          ).status
        ).toBe(200);
        const tgOkRes = await postWebhookTest();
        expect(tgOkRes.status).toBe(200);
        expect(JSON.parse(captured[1].body)).toMatchObject({ chat_id: "-1001234567890" });

        expect((await postSettingsF45({ "notifications.format": "pushover" })).status).toBe(200);
        const poOkRes = await postWebhookTest();
        expect(poOkRes.status).toBe(200);
        expect(JSON.parse(captured[2].body)).toMatchObject({
          token: "appToken123456",
          user: "userKey987654",
          priority: -1,
        });

        process.env.PINGUFUNK_WEBHOOK_TOKEN = "not-a-pair";
        const poFailRes = await postWebhookTest();
        expect(poFailRes.status).toBe(400);
        expect(captured).toHaveLength(3);
      } finally {
        delete process.env.PINGUFUNK_WEBHOOK_URL;
        delete process.env.PINGUFUNK_WEBHOOK_TOKEN;
        clearSettingsCache();
        await new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        });
      }
    }

    // --- O4.2: /api/cache enrichment health summary & selective broadcaster reset ---
    {
      const { GET: getCacheRoute, DELETE: deleteCacheRoute } =
        await import("../../src/app/api/cache/route");
      const { urlIdentityHash } = await import("../../src/sources/enrichment-store");

      await prisma.sourceEnrichment.deleteMany();
      const now = new Date();
      const future = new Date(now.getTime() + 60 * 60 * 1000);
      const past = new Date(now.getTime() - 60 * 1000);

      await prisma.sourceEnrichment.createMany({
        data: [
          {
            urlHash: urlIdentityHash("https://cdn.example/o42-api/ard-ok.mp4"),
            sourceModule: "ard",
            audioLanguage: "de",
            width: 1920,
            height: 1080,
            status: "ok",
            enrichedAt: now,
            expiresAt: future,
          },
          {
            urlHash: urlIdentityHash("https://cdn.example/o42-api/zdf-ok.mp4"),
            sourceModule: "zdf",
            audioLanguage: "de",
            width: 1920,
            height: 1080,
            status: "ok",
            enrichedAt: now,
            expiresAt: future,
          },
          {
            urlHash: urlIdentityHash("https://cdn.example/o42-api/zdf-incomplete.mp4"),
            sourceModule: "zdf",
            audioLanguage: "de",
            width: null,
            height: null,
            status: "ok",
            enrichedAt: now,
            expiresAt: future,
          },
          {
            urlHash: urlIdentityHash("https://cdn.example/o42-api/zdf-unavailable.mp4"),
            sourceModule: "zdf",
            audioLanguage: null,
            width: null,
            height: null,
            status: "unavailable",
            enrichedAt: now,
            expiresAt: future,
          },
          {
            urlHash: urlIdentityHash("https://cdn.example/o42-api/zdf-expired.mp4"),
            sourceModule: "zdf",
            audioLanguage: "de",
            width: 1280,
            height: 720,
            status: "ok",
            enrichedAt: past,
            expiresAt: past,
          },
          {
            urlHash: urlIdentityHash("https://cdn.example/o42-api/arte-ok.mp4"),
            sourceModule: "arte",
            audioLanguage: "de",
            width: 1920,
            height: 1080,
            status: "ok",
            enrichedAt: now,
            expiresAt: future,
          },
        ],
      });

      const cacheStatsRes = await getCacheRoute();
      expect(cacheStatsRes.status).toBe(200);
      expect(cacheStatsRes.headers.get("Cache-Control")).toBe("no-store");
      const cacheStats = (await cacheStatsRes.json()) as {
        tvdbSeries: number;
        tvdbEpisodes: number;
        enrichmentHealth: {
          modules: Array<{
            sourceModule: string;
            total: number;
            okComplete: number;
            okIncomplete: number;
            unavailable: number;
          }>;
          totals: { total: number; okComplete: number; okIncomplete: number; unavailable: number };
        };
      };
      expect(typeof cacheStats.tvdbSeries).toBe("number");
      expect(typeof cacheStats.tvdbEpisodes).toBe("number");
      expect(cacheStats.enrichmentHealth.modules.map((m) => m.sourceModule)).toEqual([
        "ard",
        "zdf",
        "arte",
        "srf",
        "orf",
        "youtube",
        "generic",
      ]);
      expect(cacheStats.enrichmentHealth.modules.find((m) => m.sourceModule === "ard")).toEqual({
        sourceModule: "ard",
        total: 1,
        okComplete: 1,
        okIncomplete: 0,
        unavailable: 0,
      });
      expect(cacheStats.enrichmentHealth.modules.find((m) => m.sourceModule === "zdf")).toEqual({
        sourceModule: "zdf",
        total: 3,
        okComplete: 1,
        okIncomplete: 1,
        unavailable: 1,
      });
      expect(cacheStats.enrichmentHealth.modules.find((m) => m.sourceModule === "arte")).toEqual({
        sourceModule: "arte",
        total: 1,
        okComplete: 1,
        okIncomplete: 0,
        unavailable: 0,
      });
      expect(cacheStats.enrichmentHealth.totals).toEqual({
        total: 5,
        okComplete: 3,
        okIncomplete: 1,
        unavailable: 1,
      });

      const makeCacheDelete = (query = "", headers: Record<string, string> = {}) =>
        deleteCacheRoute(
          new NextRequest(`http://localhost:3000/api/cache${query}`, {
            method: "DELETE",
            headers: {
              Host: "localhost:3000",
              Origin: "http://localhost:3000",
              "Sec-Fetch-Site": "same-origin",
              ...headers,
            },
          })
        );

      // CSRF blocks cross-site/cross-origin selective enrichment resets (403, 0 deletions)
      expect(
        (
          await makeCacheDelete("?scope=enrichment&sourceModule=zdf", {
            Origin: "https://evil.example",
          })
        ).status
      ).toBe(403);
      expect(
        (
          await makeCacheDelete("?scope=enrichment&sourceModule=zdf", {
            "Sec-Fetch-Site": "cross-site",
          })
        ).status
      ).toBe(403);

      // Invalid, malformed, or duplicate scope/sourceModule rejected cleanly (400, 0 deletions)
      for (const badQuery of [
        "?scope=unknown",
        "?scope=",
        "?sourceModule=zdf",
        "?scope=enrichment&sourceModule=rtlplus",
        "?scope=enrichment&sourceModule=ZDF",
        "?scope=enrichment&sourceModule=",
        "?scope=enrichment&scope=bogus",
        "?scope=enrichment&sourceModule=zdf&sourceModule=ard",
        "?scope=enrichment&sourceModule=zdf&sourceModule=invalid",
      ]) {
        expect((await makeCacheDelete(badQuery)).status).toBe(400);
      }
      expect(await prisma.sourceEnrichment.count()).toBe(6);

      // Maintenance mode (PINGUFUNK_WRITES_ENABLED=0): enrichment resets -> 503 with 0 deletions,
      // while parameterless DELETE /api/cache stays 200 and preserves all DB rows.
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
      try {
        expect((await makeCacheDelete("?scope=enrichment&sourceModule=zdf")).status).toBe(503);
        expect((await makeCacheDelete("?scope=enrichment")).status).toBe(503);
        expect(await prisma.sourceEnrichment.count()).toBe(6);

        const readOnlyMemClear = await makeCacheDelete();
        expect(readOnlyMemClear.status).toBe(200);
        expect(await readOnlyMemClear.json()).toMatchObject({
          success: true,
          cleared: { legacyDatabaseRows: "preserved" },
        });
        expect(await prisma.sourceEnrichment.count()).toBe(6);
      } finally {
        vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
      }

      // Parameterless DELETE /api/cache preserves DB rows when writes are enabled too
      expect((await makeCacheDelete()).status).toBe(200);
      expect(await prisma.sourceEnrichment.count()).toBe(6);

      // Selective reset deletes ONLY ZDF rows (3 active + 1 expired), leaving ARD & ARTE untouched
      const zdfDeleteRes = await makeCacheDelete("?scope=enrichment&sourceModule=zdf");
      expect(zdfDeleteRes.status).toBe(200);
      expect(await zdfDeleteRes.json()).toEqual({
        success: true,
        scope: "enrichment",
        sourceModule: "zdf",
        deletedCount: 4,
      });

      const afterZdfBody = (await (await getCacheRoute()).json()) as typeof cacheStats;
      expect(afterZdfBody.enrichmentHealth.modules.find((m) => m.sourceModule === "zdf")).toEqual({
        sourceModule: "zdf",
        total: 0,
        okComplete: 0,
        okIncomplete: 0,
        unavailable: 0,
      });
      expect(afterZdfBody.enrichmentHealth.modules.find((m) => m.sourceModule === "ard")).toEqual({
        sourceModule: "ard",
        total: 1,
        okComplete: 1,
        okIncomplete: 0,
        unavailable: 0,
      });
      expect(afterZdfBody.enrichmentHealth.modules.find((m) => m.sourceModule === "arte")).toEqual({
        sourceModule: "arte",
        total: 1,
        okComplete: 1,
        okIncomplete: 0,
        unavailable: 0,
      });

      // Unscoped enrichment reset deletes all remaining rows across all modules
      const allDeleteRes = await makeCacheDelete("?scope=enrichment");
      expect(allDeleteRes.status).toBe(200);
      expect(await allDeleteRes.json()).toEqual({
        success: true,
        scope: "enrichment",
        sourceModule: "all",
        deletedCount: 2,
      });
      expect(await prisma.sourceEnrichment.count()).toBe(0);
      const afterAllBody = (await (await getCacheRoute()).json()) as typeof cacheStats;
      expect(afterAllBody.enrichmentHealth.totals).toEqual({
        total: 0,
        okComplete: 0,
        okIncomplete: 0,
        unavailable: 0,
      });
    }

    // E3.2: Typed setting readers (defaults + fail-closed SettingConfigurationError) & targeted cache invalidation
    {
      const { clearSettingsCache, getBooleanSetting, getEnumSetting, getNumberSetting } =
        await import("../../src/lib/settings");
      const { SettingConfigurationError } = await import("../../src/lib/settings-schema");
      const { cacheContextEpoch, tvdbCache } = await import("../../src/lib/cache");
      const { POST: postSettings } = await import("../../src/app/api/settings/route");

      await prisma.config.deleteMany();
      clearSettingsCache();

      // Missing rows select DEFAULT_PRODUCT_SETTINGS cleanly.
      expect(await getBooleanSetting("download.convertToMkv")).toBe(true);
      expect(await getBooleanSetting("download.includeOriginalAudio")).toBe(false);
      expect(await getNumberSetting("matching.minDuration")).toBe(300);
      expect(await getEnumSetting("download.quality")).toBe("all");

      // Corrupt stored DB values fail closed with SettingConfigurationError.
      await prisma.config.createMany({
        data: [
          { key: "download.convertToMkv", value: "not-a-boolean" },
          { key: "matching.minDuration", value: "-5" },
          { key: "download.quality", value: "4k-invalid" },
        ],
      });
      clearSettingsCache();
      await expect(getBooleanSetting("download.convertToMkv")).rejects.toBeInstanceOf(
        SettingConfigurationError
      );
      await expect(getNumberSetting("matching.minDuration")).rejects.toBeInstanceOf(
        SettingConfigurationError
      );
      await expect(getEnumSetting("download.quality")).rejects.toBeInstanceOf(
        SettingConfigurationError
      );
      await prisma.config.deleteMany();
      clearSettingsCache();

      // Targeted invalidation: changing notifications.expiringDays preserves tvdbCache & epoch,
      // while changing matching.minDuration clears them.
      const epochBefore = cacheContextEpoch();
      tvdbCache.set("e32-cache-probe", {
        id: 999_001,
        name: "Synthetic Probe",
        germanName: "Synthetic Probe",
        aliases: [],
        episodes: [],
      });

      const notifyRes = await postSettings(
        new NextRequest("http://fixture.invalid/api/settings", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://fixture.invalid",
          },
          body: JSON.stringify({ "notifications.expiringDays": "5" }),
        })
      );
      expect(notifyRes.status).toBe(200);
      expect(tvdbCache.get("e32-cache-probe")).toBeDefined();
      expect(cacheContextEpoch()).toBe(epochBefore);

      const matchingRes = await postSettings(
        new NextRequest("http://fixture.invalid/api/settings", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://fixture.invalid",
          },
          body: JSON.stringify({ "matching.minDuration": "240" }),
        })
      );
      expect(matchingRes.status).toBe(200);
      expect(tvdbCache.get("e32-cache-probe")).toBeUndefined();
      expect(cacheContextEpoch()).toBeGreaterThan(epochBefore);
    }

    await prisma.sourceEnrichment.deleteMany();
    await prisma.arrMovie.deleteMany();
    await prisma.generatedRuleset.deleteMany();
    await prisma.config.deleteMany();
  }, 45_000);

  it(`invalidates settings process singleton when globalThis.prisma resets on the same ${provider} URL`, async () => {
    directory = mkdtempSync(path.join(tmpdir(), "pingufunk-singleton-reset-"));
    let url = `file:${path.join(directory, "database.sqlite")}`;
    if (provider === "postgresql") {
      const target = new URL(pgUrl!);
      target.searchParams.set("schema", "p12_settings");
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
        timeout: 30_000,
      }).status
    ).toBe(0);

    // Cycle 1: populate the globalThis settings cache against this URL.
    vi.resetModules();
    let db = await import("@/lib/db");
    disconnect = () => db.prisma.$disconnect();
    let settings = await import("@/lib/settings");
    await db.prisma.config.upsert({
      where: { key: "download.path" },
      create: { key: "download.path", value: "/synthetic-first" },
      update: { value: "/synthetic-first" },
    });
    await db.prisma.config.upsert({
      where: { key: "download.convertToMkv" },
      create: { key: "download.convertToMkv", value: "false" },
      update: { value: "false" },
    });
    expect(await settings.getSetting("download.path")).toBe("/synthetic-first");
    expect(await settings.isMkvConversionEnabled()).toBe(false);

    // Simulate a second integration test reusing the identical DATABASE_URL after
    // resetting globalThis.prisma + vi.resetModules() without calling clearSettingsCache().
    await db.prisma.$disconnect();
    disconnect = undefined;
    delete (globalThis as { prisma?: unknown }).prisma;
    vi.resetModules();

    db = await import("@/lib/db");
    disconnect = () => db.prisma.$disconnect();
    settings = await import("@/lib/settings");
    try {
      await db.prisma.config.upsert({
        where: { key: "download.path" },
        create: { key: "download.path", value: "/synthetic-second" },
        update: { value: "/synthetic-second" },
      });
      await db.prisma.config.upsert({
        where: { key: "download.convertToMkv" },
        create: { key: "download.convertToMkv", value: "true" },
        update: { value: "true" },
      });

      expect(await settings.getSetting("download.path")).toBe("/synthetic-second");
      expect(await settings.isMkvConversionEnabled()).toBe(true);
    } finally {
      await db.prisma.config.deleteMany({
        where: { key: { in: ["download.path", "download.convertToMkv"] } },
      });
    }
  }, 30_000);

  it(`revokes all Web-UI sessions durably via monotonic epoch and reports YouTube cookies status on ${provider} (W2.1)`, async () => {
    directory = mkdtempSync(path.join(tmpdir(), "pingufunk-w21-auth-"));
    const target = provider === "postgresql" ? new URL(pgUrl!) : null;
    target?.searchParams.set("schema", "p12_settings");
    const dbUrl = target?.href ?? `file:${path.join(directory, "db.sqlite")}`;
    const cookiesFile = path.join(directory, "yt_cookies.txt");
    writeFileSync(
      cookiesFile,
      "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1893456000\tCONSENT\tYES+cb\n",
      "utf8"
    );

    vi.stubEnv("DATABASE_URL", dbUrl);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    vi.stubEnv("PINGUFUNK_UI_PASSWORD", "w21-integration-secret");
    vi.stubEnv("PINGUFUNK_UI_PASSWORD_FILE", undefined);
    vi.stubEnv("PINGUFUNK_YTDLP_COOKIES_FILE", cookiesFile);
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
    const {
      UI_SESSION_EPOCH_KEY,
      getUiSessionEpoch,
      resetUiSessionEpochCacheForTest,
      revokeAllUiSessions,
    } = await import("@/lib/ui-session-revocation");
    const { UI_SESSION_COOKIE_NAME, resetLoginRateLimitsForTest } = await import("@/lib/ui-auth");
    const { POST: loginRoute } = await import("@/app/api/auth/login/route");
    const { GET: sessionRoute } = await import("@/app/api/auth/session/route");
    const { POST: logoutAllRoute } = await import("@/app/api/auth/logout-all/route");
    const {
      GET: settingsGetRoute,
      POST: settingsPostRoute,
      DELETE: settingsDeleteRoute,
    } = await import("@/app/api/settings/route");
    const { GET: exportRoute } = await import("@/app/api/settings/export/route");
    const { POST: importRoute } = await import("@/app/api/settings/import/route");
    const { proxy } = await import("@/proxy");

    try {
      await prisma.config.deleteMany({ where: { key: UI_SESSION_EPOCH_KEY } });
      resetUiSessionEpochCacheForTest();
      resetLoginRateLimitsForTest();

      // 1. Login issues an epoch-0 v2 cookie accepted by proxy + /api/auth/session.
      const login1 = await loginRoute(
        new NextRequest("http://localhost:3000/api/auth/login", {
          method: "POST",
          headers: {
            Host: "localhost:3000",
            Origin: "http://localhost:3000",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ password: "w21-integration-secret" }),
        })
      );
      expect(login1.status).toBe(200);
      const token0 = login1.cookies.get(UI_SESSION_COOKIE_NAME)?.value;
      expect(token0?.startsWith("v2.0.")).toBe(true);

      const session0 = await sessionRoute(
        new NextRequest("http://localhost:3000/api/auth/session", {
          headers: { Cookie: `${UI_SESSION_COOKIE_NAME}=${token0}` },
        })
      );
      expect(session0.status).toBe(200);
      expect(await session0.json()).toEqual({
        enabled: true,
        authenticated: true,
        status: "present",
      });

      // 2. Unauthenticated logout-all is rejected with 401; authenticated logout-all increments epoch to 1.
      const unauthRevoke = await logoutAllRoute(
        new NextRequest("http://localhost:3000/api/auth/logout-all", {
          method: "POST",
          headers: { Host: "localhost:3000", Origin: "http://localhost:3000" },
        })
      );
      expect(unauthRevoke.status).toBe(401);

      const revokeRes = await logoutAllRoute(
        new NextRequest("http://localhost:3000/api/auth/logout-all", {
          method: "POST",
          headers: {
            Host: "localhost:3000",
            Origin: "http://localhost:3000",
            Cookie: `${UI_SESSION_COOKIE_NAME}=${token0}`,
          },
        })
      );
      expect(revokeRes.status).toBe(200);
      expect(await revokeRes.json()).toEqual({ success: true, enabled: true });

      const storedEpoch = await prisma.config.findUnique({ where: { key: UI_SESSION_EPOCH_KEY } });
      expect(storedEpoch?.value).toBe("1");

      // 3. Previously valid token0 is immediately rejected by proxy & /api/auth/session.
      const staleProxyRes = await proxy(
        new NextRequest("http://localhost:3000/api/settings", {
          headers: { Cookie: `${UI_SESSION_COOKIE_NAME}=${token0}` },
        })
      );
      expect(staleProxyRes.status).toBe(401);

      const staleSessionRes = await sessionRoute(
        new NextRequest("http://localhost:3000/api/auth/session", {
          headers: { Cookie: `${UI_SESSION_COOKIE_NAME}=${token0}` },
        })
      );
      expect(await staleSessionRes.json()).toEqual({
        enabled: true,
        authenticated: false,
        status: "present",
      });

      // 4. Immediate same-second relogin receives epoch-1 token that unlocks proxy + settings.
      const login2 = await loginRoute(
        new NextRequest("http://localhost:3000/api/auth/login", {
          method: "POST",
          headers: {
            Host: "localhost:3000",
            Origin: "http://localhost:3000",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ password: "w21-integration-secret" }),
        })
      );
      expect(login2.status).toBe(200);
      const token1 = login2.cookies.get(UI_SESSION_COOKIE_NAME)?.value;
      expect(token1?.startsWith("v2.1.")).toBe(true);

      const freshProxyRes = await proxy(
        new NextRequest("http://localhost:3000/api/settings", {
          headers: { Cookie: `${UI_SESSION_COOKIE_NAME}=${token1}` },
        })
      );
      expect(freshProxyRes.status).toBe(200);

      // 5. Internal epoch key is never readable, writable, deletable, exportable, or importable
      // via /api/settings*, and GET /api/settings exposes X-Pingufunk-Youtube-Cookies-Status.
      const settingsRes = await settingsGetRoute(
        new NextRequest("http://localhost:3000/api/settings")
      );
      expect(settingsRes.status).toBe(200);
      expect(settingsRes.headers.get("x-pingufunk-youtube-cookies-status")).toBe("present");
      const settingsBody = (await settingsRes.json()) as Record<string, string>;
      expect(settingsBody[UI_SESSION_EPOCH_KEY]).toBeUndefined();

      expect(
        (
          await settingsGetRoute(
            new NextRequest(
              `http://localhost:3000/api/settings?key=${encodeURIComponent(UI_SESSION_EPOCH_KEY)}`
            )
          )
        ).status
      ).toBe(404);
      expect(
        (
          await settingsPostRoute(
            new NextRequest("http://localhost:3000/api/settings", {
              method: "POST",
              headers: {
                Host: "localhost:3000",
                Origin: "http://localhost:3000",
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ key: UI_SESSION_EPOCH_KEY, value: "0" }),
            })
          )
        ).status
      ).toBe(404);
      expect(
        (
          await settingsDeleteRoute(
            new NextRequest(
              `http://localhost:3000/api/settings?key=${encodeURIComponent(UI_SESSION_EPOCH_KEY)}`,
              {
                method: "DELETE",
                headers: { Host: "localhost:3000", Origin: "http://localhost:3000" },
              }
            )
          )
        ).status
      ).toBe(400);

      const exportRes = await exportRoute(
        new NextRequest("http://localhost:3000/api/settings/export")
      );
      const exportBody = (await exportRes.json()) as {
        schema: string;
        exportedAt: string;
        settings: Record<string, string>;
        rulesets: unknown[];
        youtube: unknown;
      };
      expect(exportBody.settings[UI_SESSION_EPOCH_KEY]).toBeUndefined();

      const importInternalRes = await importRoute(
        new NextRequest("http://localhost:3000/api/settings/import", {
          method: "POST",
          headers: {
            Host: "localhost:3000",
            Origin: "http://localhost:3000",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            ...exportBody,
            settings: { ...exportBody.settings, [UI_SESSION_EPOCH_KEY]: "0" },
          }),
        })
      );
      expect(importInternalRes.status).toBe(400);

      // 6. Concurrent revokeAllUiSessions() stays strictly monotonic and never downgrades cache.
      const concurrent = await Promise.all([revokeAllUiSessions(), revokeAllUiSessions()]);
      expect(new Set(concurrent).size).toBe(2);
      const highestEpoch = Math.max(...concurrent);
      expect(highestEpoch).toBe(3);
      expect(await getUiSessionEpoch()).toBe(highestEpoch);

      // 7. Corrupt persisted epoch fails closed immediately even when cache was previously warm.
      await prisma.config.update({
        where: { key: UI_SESSION_EPOCH_KEY },
        data: { value: "not-a-number" },
      });
      await expect(getUiSessionEpoch({ bypassCache: true })).rejects.toThrow();
      // Subsequent cached proxy/session reads must also fail closed (stale cache cleared on corruption).
      expect(
        (
          await proxy(
            new NextRequest("http://localhost:3000/api/settings", {
              headers: { Cookie: `${UI_SESSION_COOKIE_NAME}=${token1}` },
            })
          )
        ).status
      ).toBe(503);
      expect(
        (
          await sessionRoute(
            new NextRequest("http://localhost:3000/api/auth/session", {
              headers: { Cookie: `${UI_SESSION_COOKIE_NAME}=${token1}` },
            })
          )
        ).status
      ).toBe(503);
    } finally {
      resetUiSessionEpochCacheForTest();
      resetLoginRateLimitsForTest();
      await prisma.config.deleteMany({ where: { key: UI_SESSION_EPOCH_KEY } });
    }
  }, 30_000);
}
