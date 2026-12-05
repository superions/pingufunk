import { expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ApiResultItem } from "../../src/types";

const pgEnabled = process.env.PINGUFUNK_REQUIRE_PG_TESTS === "1";
const pgUrl = process.env.PINGUFUNK_TEST_DATABASE_URL;

for (const provider of ["sqlite", "postgresql"] as const) {
  it.skipIf(provider === "postgresql" && !pgEnabled)(
    `persists SourceEnrichment facts across restarts with zero repeat broadcaster API calls on ${provider}`,
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), "pingufunk-p3-enrich-"));
      const pg = provider === "postgresql" ? new URL(pgUrl ?? "") : null;
      if (pg) {
        if (
          !["postgres:", "postgresql:"].includes(pg.protocol) ||
          !["localhost", "127.0.0.1"].includes(pg.hostname) ||
          pg.pathname !== "/pingufunk_qa"
        )
          throw Error("Disposable loopback PostgreSQL required");
        pg.searchParams.set("schema", "p3_sources");
      }

      vi.stubEnv("DATABASE_URL", pg?.href ?? `file:${path.join(root, "sources.sqlite")}`);
      vi.stubEnv("DATABASE_URL_FILE", undefined);
      vi.stubEnv("DATABASE_PROVIDER", provider);
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
      vi.resetModules();
      delete (globalThis as { prisma?: unknown }).prisma;

      expect(
        spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
          env: process.env,
          encoding: "utf8",
          timeout: 30_000,
        }).status
      ).toBe(0);

      const id = Buffer.from("crid://ard.de/synthetic/persist-item").toString("base64url");
      const mediaUrl = "https://cdn-storage.br.de/synthetic/persist-1080.mp4?token=shortlived";
      let apiCalls = 0;

      vi.stubGlobal(
        "fetch",
        vi.fn<typeof globalThis.fetch>(async () => {
          apiCalls++;
          return Response.json({
            widgets: [
              {
                id,
                type: "player_ondemand",
                blockedByLoginOnly: false,
                blockedByFsk: false,
                geoblocked: false,
                availableTo: "2099-01-01T00:00:00Z",
                mediaCollection: {
                  embedded: {
                    meta: { ovLanguageCode: "deu" },
                    streams: [
                      {
                        kind: "main",
                        media: [
                          {
                            url: mediaUrl,
                            mimeType: "video/mp4",
                            audios: [{ kind: "standard", languageCode: "deu" }],
                            maxHResolutionPx: 1920,
                            maxVResolutionPx: 1080,
                          },
                        ],
                      },
                    ],
                  },
                },
              },
            ],
          });
        })
      );

      const item: ApiResultItem = {
        channel: "BR",
        topic: "Doku",
        title: "Persistenter Test",
        description: "",
        duration: 2700,
        size: 100,
        filmlisteTimestamp: 1_700_000_000,
        url_website: `https://www.ardmediathek.de/video/${id}`,
        url_video_hd: mediaUrl,
        url_video: "",
        url_video_low: "",
      };

      const { prisma } = await import("../../src/lib/db");
      const { enrichSourceAudio, clearEnrichmentMemoryState } =
        await import("../../src/sources/registry");

      try {
        // 1. First enrichment fetches ARD API and persists SourceEnrichment row
        const first = (await enrichSourceAudio([item])).get(item)!;
        expect(apiCalls).toBe(1);
        expect(first[0]).toMatchObject({
          audioLanguage: "de",
          sourceVideoDimensions: [{ url: mediaUrl, width: 1920, height: 1080 }],
        });
        expect(await prisma.sourceEnrichment.count()).toBe(1);

        // 2. Simulate restart / cache clear + rotating query signature -> served from DB with 0 API calls
        clearEnrichmentMemoryState();
        const rotatedItem: ApiResultItem = {
          ...item,
          url_video_hd: "https://cdn-storage.br.de/synthetic/persist-1080.mp4?token=new-sig",
        };
        const second = (await enrichSourceAudio([rotatedItem])).get(rotatedItem)!;
        expect(apiCalls).toBe(1);
        expect(second[0]).toMatchObject({
          audioLanguage: "de",
          sourceVideoDimensions: [{ url: rotatedItem.url_video_hd, width: 1920, height: 1080 }],
        });

        // 3. Read-only mode (PINGUFUNK_WRITES_ENABLED=0) reads warm rows cleanly without DB write errors
        vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
        const third = (await enrichSourceAudio([rotatedItem])).get(rotatedItem)!;
        expect(third[0].audioLanguage).toBe("de");
        expect(apiCalls).toBe(1);

        // 4. Cycle 3 regression: availableUntil clamps expiresAt so expired rights are not served as valid
        vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
        const { saveStoredEnrichment, getStoredEnrichment } =
          await import("../../src/sources/enrichment-store");
        const expiredUrl = "https://cdn-storage.br.de/synthetic/expired-item.mp4";
        await saveStoredEnrichment(expiredUrl, {
          sourceModule: "ard",
          audioLanguage: "de",
          originalVersion: false,
          audioDescription: false,
          signLanguage: false,
          clearSpeech: false,
          availableUntil: new Date(Date.now() - 1_000),
          status: "ok",
        });
        expect(await getStoredEnrichment(expiredUrl)).toBeNull();
      } finally {
        vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
        if (pg) {
          await prisma.sourceEnrichment.deleteMany();
        }
        await prisma.$disconnect();
        delete (globalThis as { prisma?: unknown }).prisma;
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        vi.resetModules();
        await rm(root, { recursive: true, force: true });
      }
    },
    20_000
  );
}
