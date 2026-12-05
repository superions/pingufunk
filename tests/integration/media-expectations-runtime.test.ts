import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { NextRequest } from "next/server";
import { generateFakeNzb, parseNzbContent } from "@/services/nzb-release";
import {
  buildReleaseJobSpec,
  createJobSpec,
  parseJobSpec,
  readPersistedJobSpec,
  serializeJobSpec,
} from "@/lib/job-spec";
import { mediaSourceIdentity } from "@/sources/enrichment-store";
import { syntheticYoutubeSource } from "@/lib/__fixtures__/youtube";
import { programmeBinding, pairedProgrammeBindings } from "@/lib/__fixtures__/mediathek-programme";

vi.mock("@/server/download-manager", () => ({ startDownloadProcessing: vi.fn(async () => {}) }));

const enabled = process.env.PINGUFUNK_REQUIRE_PG_TESTS === "1";
const pgUrl = process.env.PINGUFUNK_TEST_DATABASE_URL;
if (enabled) {
  const url = new URL(pgUrl ?? "");
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    url.pathname !== "/pingufunk_qa"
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

for (const provider of ["sqlite", "postgresql"] as const) {
  it.skipIf(provider === "postgresql" && !enabled)(
    `persists flat job_spec_v1 and keeps legacy v3/v5/v6/v7 rows readable and retryable on ${provider}`,
    async () => {
      directory = mkdtempSync(path.join(tmpdir(), "pingufunk-jobspec-"));
      let url = `file:${path.join(directory, "database.sqlite")}`;
      if (provider === "postgresql") {
        const parsed = new URL(pgUrl!);
        parsed.searchParams.set("schema", "p09_runtime");
        url = parsed.href;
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
      expect(migrated.status).toBe(0);
      delete (globalThis as { prisma?: unknown }).prisma;
      vi.resetModules();

      let { prisma } = await import("@/lib/db");
      disconnect = () => prisma.$disconnect();
      await prisma.download.deleteMany();

      // 1. New MP4 & HLS releases emit flat job_spec_v1 through NZB + SAB addfile
      const mp4Url = "https://cdn-storage.br.de/synthetic/film-1080.mp4";
      const hlsUrl = "https://manifest.arte.example/master.m3u8";
      const mp4Spec = buildReleaseJobSpec({ audioLanguage: "de", duration: 5400 }, mp4Url, {
        renditionIdentity: mediaSourceIdentity(mp4Url),
      });
      const hlsSpec = createJobSpec({ url: hlsUrl, audioLanguage: "de" });
      expect(mp4Spec).toEqual({ schema: "job_spec_v1", transport: "mp4", audioLanguage: "de" });
      expect(hlsSpec).toEqual({ schema: "job_spec_v1", transport: "hls", audioLanguage: "de" });

      const nzb = generateFakeNzb({
        title: "Synthetic.Film.2024.GERMAN.1080p",
        url: mp4Url,
        mediaExpectations: mp4Spec,
      });
      expect(parseNzbContent(nzb)?.mediaExpectations).toEqual(mp4Spec);

      const { POST } = await import("@/app/api/route");
      const res = await POST(
        new NextRequest("http://localhost/api?mode=addfile&cat=radarr", {
          method: "POST",
          body: nzb,
        })
      );
      expect(res.status).toBe(200);
      const addedId = (await res.json()).nzo_ids[0] as string;
      const saved = await prisma.download.findUnique({ where: { id: addedId } });
      expect(saved?.mediaExpectations).toBe(serializeJobSpec(mp4Spec));

      // 2. Seed historical v3, v5, v6, v7 rows directly in DB and prove read + retry compatibility
      const ytSource = syntheticYoutubeSource();
      const legacyPayloads: Array<{
        id: string;
        url: string;
        raw: unknown;
        expectedTransport: string;
      }> = [
        {
          id: "legacy-v3",
          url: mp4Url,
          raw: {
            version: 3,
            mediaKind: "series",
            durations: { source: null, metadata: null },
            audio: null,
            sourceAudio: {
              provider: "ard_media",
              videoId: "crid_test",
              language: "de",
              mediaIdentity: mediaSourceIdentity(mp4Url),
            },
            resolution: null,
          },
          expectedTransport: "mp4",
        },
        {
          id: "legacy-v5",
          url: `https://www.youtube.com/watch?v=${ytSource.videoId}`,
          raw: {
            version: 5,
            mediaKind: "series",
            durations: { source: null, metadata: null },
            audio: null,
            sourceAudio: {
              provider: "youtube",
              videoId: ytSource.videoId,
              channelId: ytSource.channelId,
              language: "de",
              mediaIdentity: "a".repeat(64),
              selection: ytSource.selection,
            },
            resolution: null,
            sourceRef: ytSource,
          },
          expectedTransport: "youtube",
        },
        {
          id: "legacy-v6",
          url: "https://example.invalid/solstice.mp4",
          raw: {
            version: 6,
            mediaKind: "series",
            durations: {
              source: { seconds: 120, provenance: "source_catalogue", tolerancePercent: 10 },
              metadata: { seconds: 120, provenance: "episode_metadata", tolerancePercent: 10 },
            },
            audio: "de",
            sourceAudio: null,
            resolution: null,
            sourceProgramme: {
              ...programmeBinding,
              tvdbId: 123,
              topic: "Synthetic Series",
              renditionIdentity: mediaSourceIdentity("https://example.invalid/solstice.mp4"),
            },
          },
          expectedTransport: "mp4",
        },
        {
          id: "legacy-v7",
          url: "https://example.invalid/whole.mp4",
          raw: {
            version: 7,
            mediaKind: "series",
            durations: {
              source: { seconds: 120, provenance: "source_catalogue", tolerancePercent: 10 },
              metadata: { seconds: 120, provenance: "episode_metadata", tolerancePercent: 10 },
            },
            audio: "de",
            sourceAudio: null,
            resolution: null,
            sourceProgramme: {
              website: pairedProgrammeBindings[0].website,
              source: pairedProgrammeBindings[0].source,
              tvdbId: 123,
              topic: "Synthetic Series",
              targets: [
                { season: 0, episode: 2 },
                { season: 0, episode: 3 },
              ],
              renditionIdentity: mediaSourceIdentity("https://example.invalid/whole.mp4"),
            },
          },
          expectedTransport: "mp4",
        },
      ];

      for (const entry of legacyPayloads) {
        await prisma.download.create({
          data: {
            id: entry.id,
            title: `Legacy.${entry.id}`,
            url: entry.url,
            category: "sonarr",
            status: "failed",
            progress: 0,
            mediaExpectations: JSON.stringify(entry.raw),
          },
        });
      }

      // Restart Prisma connection and retry every legacy row cleanly
      await prisma.$disconnect();
      delete (globalThis as { prisma?: unknown }).prisma;
      vi.resetModules();
      ({ prisma } = await import("@/lib/db"));
      disconnect = () => prisma.$disconnect();
      const { retryDownload } = await import("@/services/download");

      for (const entry of legacyPayloads) {
        const row = await prisma.download.findUnique({ where: { id: entry.id } });
        const spec = readPersistedJobSpec(row?.mediaExpectations, row?.url);
        expect(spec?.schema).toBe("job_spec_v1");
        expect(spec?.transport).toBe(entry.expectedTransport);
        expect(spec?.audioLanguage).toBe("de");
        expect((await retryDownload(entry.id))?.id).toBeTruthy();
      }

      // Malformed payload fails closed (including invalid adapted legacy bounds)
      expect(() => parseJobSpec('{"version":99}')).toThrow("Invalid job specification");
      expect(() => parseJobSpec('{"schema":"job_spec_v1","transport":"youtube"}')).toThrow(
        "Invalid job specification"
      );
      expect(() =>
        parseJobSpec(
          JSON.stringify({
            version: 6,
            programme: {
              url: mp4Url,
              segments: [{ url: mp4Url, durationSeconds: -10 }],
            },
          }),
          mp4Url
        )
      ).toThrow("Invalid job specification");

      await prisma.download.deleteMany();
    },
    30_000
  );
}
