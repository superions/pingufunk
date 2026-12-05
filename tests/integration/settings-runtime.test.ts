import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { NextRequest } from "next/server";
import { selectedTestBackends } from "./backend-selection";

// Network providers are not part of the persistence contract.
vi.mock("@/services/srgssr-api", () => ({ clearTokenCache: vi.fn() }));
vi.mock("@/services/tvdb", () => ({ clearTvdbTokenCache: vi.fn() }));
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
    await prisma.config.createMany({
      data: [
        { key: "api.tvdb.key", value: "legacy-db-tvdb-secret-999" },
        { key: "internal.queue.paused", value: "true" },
        {
          key: "internal.youtube.registry.v1",
          value: JSON.stringify({
            version: 1,
            channels: [{ id: "UC1234567890123456789012", name: "Backup Channel", enabled: true }],
            programMappings: [
              {
                kind: "movie",
                channelId: "UC1234567890123456789012",
                sourceId: "dQw4w9WgXcQ",
                name: "Backup Film",
                targetId: 550,
                enabled: true,
              },
            ],
          }),
        },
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
    expect(exportedJson.youtube?.channels).toHaveLength(1);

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

    // Real atomic import restores settings, rulesets, and YouTube registry.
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
    expect(
      (await prisma.config.findUnique({ where: { key: "internal.youtube.registry.v1" } }))?.value
    ).toContain("Backup Channel");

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
              catalogueUpdatedAt: 1_700_000_000,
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
              catalogueUpdatedAt: 1_700_000_000,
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
              catalogueUpdatedAt: 1_700_000_000,
              urlVideo: "https://cdn.example/diagnose-ad.mp4",
              urlVideoLow: "",
              urlVideoHd: "",
              urlSubtitle: "",
              urlWebsite: "https://www.ardmediathek.de/video/diagnose-ad",
              isNew: false,
            },
          ],
          recent: async () => [],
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
    process.env.PINGUFUNK_WRITES_ENABLED = "1";

    // --- E3.3: Connection test route (reachable, 401 auth error, CredentialConfigurationError) ---
    const { POST: testConn } = await import("../../src/app/api/settings/test-connection/route");
    const originalFetch = globalThis.fetch;
    try {
      process.env.PINGUFUNK_TMDB_READ_TOKEN = "secret-tmdb-token-xyz";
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
      expect(JSON.stringify(okConnData)).not.toContain("secret-tmdb-token-xyz");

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
      expect(badCredText).not.toContain("secret-tmdb-token-xyz");
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.PINGUFUNK_TMDB_READ_TOKEN;
      delete process.env.PINGUFUNK_TMDB_READ_TOKEN_FILE;
    }

    await prisma.sourceEnrichment.deleteMany();
    await prisma.arrMovie.deleteMany();
    await prisma.generatedRuleset.deleteMany();
    await prisma.config.deleteMany();
  }, 45_000);
}
