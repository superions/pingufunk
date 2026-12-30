import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { catalogueEntryId, catalogueEntryToApiItem, type CatalogueEntry } from "@/catalogue/types";
import { selectedTestBackends } from "./backend-selection";

const backends = selectedTestBackends();
const pgUrl = process.env.PINGUFUNK_TEST_DATABASE_URL;
if (backends.includes("postgresql")) {
  if (process.env.PINGUFUNK_REQUIRE_PG_TESTS !== "1") {
    throw new Error("PostgreSQL integration project requires PINGUFUNK_REQUIRE_PG_TESTS=1");
  }
  const parsed = new URL(pgUrl ?? "");
  if (
    !["postgresql:", "postgres:"].includes(parsed.protocol) ||
    !["127.0.0.1", "localhost"].includes(parsed.hostname) ||
    parsed.pathname !== "/pingufunk_qa"
  ) {
    throw new Error("Disposable loopback PostgreSQL required");
  }
}

function compressXz(text: string): Buffer {
  const res = spawnSync("xz", ["-c", "-0"], { input: Buffer.from(text, "utf8") });
  if (res.status !== 0) throw new Error(`xz failed: ${res.stderr?.toString()}`);
  return res.stdout;
}

function makeSynthetic25kCatalogue(): CatalogueEntry[] {
  const entries: CatalogueEntry[] = [];
  const baseTs = 1760000000;
  // Insert deterministic target entries for umlaut, hyphen, topic/title, and date sorting checks.
  const targets: Array<Omit<CatalogueEntry, "id">> = [
    {
      channel: "ARD",
      topic: "Tatort",
      title: "Grauroter Morgen",
      description: "Krimi in Münster",
      duration: 5310,
      size: 1400 * 1024 * 1024,
      broadcastAt: baseTs + 50000,
      catalogueUpdatedAt: baseTs + 50000,
      urlWebsite: "https://www.ardmediathek.de/video/tatort/grauroter",
      urlVideo: "https://cdn.ard.example/tatort-grauroter-720.mp4",
      urlVideoHd: "https://cdn.ard.example/tatort-grauroter-1080.mp4",
      urlVideoLow: "",
      urlSubtitle: "",
      isNew: true,
    },
    {
      channel: "ARD",
      topic: "Tatort",
      title: "Schmale-Schultern",
      description: "Ältere Wiederholung",
      duration: 5280,
      size: 1300 * 1024 * 1024,
      broadcastAt: baseTs + 10000,
      catalogueUpdatedAt: baseTs + 49000,
      urlWebsite: "https://www.ardmediathek.de/video/tatort/schmale",
      urlVideo: "https://cdn.ard.example/tatort-schmale-720.mp4",
      urlVideoHd: "https://cdn.ard.example/tatort-schmale-1080.mp4",
      urlVideoLow: "",
      urlSubtitle: "",
      isNew: false,
    },
    {
      channel: "ZDF",
      topic: "Wilsberg",
      title: "Münster-Komplott",
      description: "Fall in Münster",
      duration: 5400,
      size: 1500 * 1024 * 1024,
      broadcastAt: baseTs + 60000,
      catalogueUpdatedAt: baseTs + 60000,
      urlWebsite: "https://www.zdf.de/wilsberg/muenster",
      urlVideo: "https://cdn.zdf.example/wilsberg-muenster.mp4",
      urlVideoHd: "https://cdn.zdf.example/wilsberg-muenster-hd.mp4",
      urlVideoLow: "",
      urlSubtitle: "",
      isNew: true,
    },
    {
      channel: "NDR",
      topic: "Der Kriminalist",
      title: "Schottys Kampf",
      description: "Krimi mit Christian Berkel",
      duration: 1800,
      size: 400 * 1024 * 1024,
      broadcastAt: baseTs + 61000,
      catalogueUpdatedAt: baseTs + 61000,
      urlWebsite: "https://www.ardmediathek.de/video/kriminalist/1",
      urlVideo: "https://cdn.ndr.example/kriminalist-1.mp4",
      urlVideoHd: "",
      urlVideoLow: "",
      urlSubtitle: "",
      isNew: false,
    },
    {
      channel: "WDR",
      topic: "Die Sendung mit der Maus",
      title: "Lach- und Sachgeschichten",
      description: "Klassiker",
      duration: 1750,
      size: 380 * 1024 * 1024,
      broadcastAt: baseTs + 62000,
      catalogueUpdatedAt: baseTs + 62000,
      urlWebsite: "https://www.ardmediathek.de/video/maus/1",
      urlVideo: "https://cdn.wdr.example/maus-1.mp4",
      urlVideoHd: "",
      urlVideoLow: "",
      urlSubtitle: "",
      isNew: false,
    },
    {
      channel: "ZDF",
      topic: "Spielfilm",
      title: "Black Box - Gefährliche Wahrheit",
      description: "Thriller aus Frankreich",
      duration: 7497,
      size: 2600 * 1024 * 1024,
      broadcastAt: baseTs + 63000,
      catalogueUpdatedAt: baseTs + 63000,
      urlWebsite: "https://www.zdf.de/video/filme/black-box",
      urlVideo: "https://cdn.zdf.example/black-box-720.mp4",
      urlVideoHd: "https://cdn.zdf.example/black-box-1080.mp4",
      urlVideoLow: "",
      urlSubtitle: "",
      isNew: true,
    },
    // R2.2a parity fixtures intentionally placed at OLD timestamps (beyond the newest 600 rows)
    // to prove stopword-only queries, ß/accents/digraphs, compounds, short titles, and description queries never drop.
    {
      channel: "BR",
      topic: "Spielfilm",
      title: "Die Straße nach München",
      description: "Drama über einen Weg durch Bayern",
      duration: 5400,
      size: 1200 * 1024 * 1024,
      broadcastAt: baseTs - 10_001,
      catalogueUpdatedAt: baseTs - 10_001,
      urlWebsite: "https://www.ardmediathek.de/video/strasse-muenchen",
      urlVideo: "https://cdn.br.example/strasse-muenchen.mp4",
      urlVideoHd: "",
      urlVideoLow: "",
      urlSubtitle: "",
      isNew: false,
    },
    {
      channel: "ARTE.DE",
      topic: "Kino",
      title: "Café Amélie",
      description: "Sonderbericht aus Paris über Göttingen",
      duration: 5100,
      size: 1100 * 1024 * 1024,
      broadcastAt: baseTs - 10_002,
      catalogueUpdatedAt: baseTs - 10_002,
      urlWebsite: "https://www.arte.tv/de/videos/cafe-amelie",
      urlVideo: "https://cdn.arte.example/cafe-amelie.mp4",
      urlVideoHd: "",
      urlVideoLow: "",
      urlSubtitle: "",
      isNew: false,
    },
    {
      channel: "ZDF",
      topic: "Unter uns",
      title: "Folge 42",
      description: "Stopwort-Titel jenseits der neuesten 600 Zeilen",
      duration: 1800,
      size: 400 * 1024 * 1024,
      broadcastAt: baseTs - 10_003,
      catalogueUpdatedAt: baseTs - 10_003,
      urlWebsite: "https://www.zdf.de/video/unter-uns-42",
      urlVideo: "https://cdn.zdf.example/unter-uns-42.mp4",
      urlVideoHd: "",
      urlVideoLow: "",
      urlSubtitle: "",
      isNew: false,
    },
    {
      channel: "ARD",
      topic: "Spielfilm",
      title: "Es",
      description: "Klassiker",
      duration: 6000,
      size: 1500 * 1024 * 1024,
      broadcastAt: baseTs - 10_004,
      catalogueUpdatedAt: baseTs - 10_004,
      urlWebsite: "https://www.ardmediathek.de/video/es",
      urlVideo: "https://cdn.ard.example/es.mp4",
      urlVideoHd: "",
      urlVideoLow: "",
      urlSubtitle: "",
      isNew: false,
    },
    {
      channel: "ZDF",
      topic: "Wir",
      title: "Staffel 1 Folge 1",
      description: "Stopwort-Serie",
      duration: 2700,
      size: 700 * 1024 * 1024,
      broadcastAt: baseTs - 10_005,
      catalogueUpdatedAt: baseTs - 10_005,
      urlWebsite: "https://www.zdf.de/video/wir-s01e01",
      urlVideo: "https://cdn.zdf.example/wir-s01e01.mp4",
      urlVideoHd: "",
      urlVideoLow: "",
      urlSubtitle: "",
      isNew: false,
    },
    {
      channel: "ZDF",
      topic: "heute-show",
      title: "Spezial vom Freitag",
      description: "Satire mit M.A.S.H. Referenz",
      duration: 1800,
      size: 450 * 1024 * 1024,
      broadcastAt: baseTs - 10_006,
      catalogueUpdatedAt: baseTs - 10_006,
      urlWebsite: "https://www.zdf.de/video/heute-show",
      urlVideo: "https://cdn.zdf.example/heute-show.mp4",
      urlVideoHd: "",
      urlVideoLow: "",
      urlSubtitle: "",
      isNew: false,
    },
    {
      channel: "NDR",
      topic: "Der Tatortreiniger",
      title: "Ganz normale Jobs",
      description: "Schotty im Einsatz",
      duration: 1800,
      size: 420 * 1024 * 1024,
      broadcastAt: baseTs - 10_007,
      catalogueUpdatedAt: baseTs - 10_007,
      urlWebsite: "https://www.ardmediathek.de/video/tatortreiniger",
      urlVideo: "https://cdn.ndr.example/tatortreiniger.mp4",
      urlVideoHd: "",
      urlVideoLow: "",
      urlSubtitle: "",
      isNew: false,
    },
    {
      channel: "ARTE.DE",
      topic: "Filmklassiker",
      title: "M",
      description: "Fritz Lang Klassiker",
      duration: 6600,
      size: 1600 * 1024 * 1024,
      broadcastAt: baseTs - 10_008,
      catalogueUpdatedAt: baseTs - 10_008,
      urlWebsite: "https://www.arte.tv/de/videos/m-klassiker",
      urlVideo: "https://cdn.arte.example/m-klassiker.mp4",
      urlVideoHd: "",
      urlVideoLow: "",
      urlSubtitle: "",
      isNew: false,
    },
    {
      channel: "ZDF",
      topic: "24",
      title: "Tag 1 Stunde 1",
      description: "Echtzeit-Serie",
      duration: 2700,
      size: 800 * 1024 * 1024,
      broadcastAt: baseTs - 10_009,
      catalogueUpdatedAt: baseTs - 10_009,
      urlWebsite: "https://www.zdf.de/video/24-s01e01",
      urlVideo: "https://cdn.zdf.example/24-s01e01.mp4",
      urlVideoHd: "",
      urlVideoLow: "",
      urlSubtitle: "",
      isNew: false,
    },
    {
      channel: "3sat",
      topic: "M.A.S.H.",
      title: "Feldlazarett Folge 1",
      description: "Klassiker",
      duration: 1500,
      size: 350 * 1024 * 1024,
      broadcastAt: baseTs - 10_010,
      catalogueUpdatedAt: baseTs - 10_010,
      urlWebsite: "https://www.3sat.de/video/mash-1",
      urlVideo: "https://cdn.3sat.example/mash-1.mp4",
      urlVideoHd: "",
      urlVideoLow: "",
      urlSubtitle: "",
      isNew: false,
    },
  ];
  for (const t of targets) {
    entries.push({ ...t, id: catalogueEntryId(t) });
  }
  const channels = ["ARD", "ZDF", "BR", "NDR", "WDR", "SWR", "ARTE.DE", "3sat", "KiKA"];
  const fillerCount = 25_000 - targets.length;
  for (let i = 0; i < fillerCount; i++) {
    const channel = channels[i % channels.length];
    const base = {
      channel,
      topic: i % 20 === 0 ? `240 Minuten Spezial ${i}` : `Magazin ${i % 400}`,
      title: `Beitrag Nummer ${i} vom Tag`,
      description: `Synthetischer Katalogeintrag ${i}`,
      duration: 600 + (i % 3600),
      size: 100 * 1024 * 1024,
      broadcastAt: baseTs + i,
      catalogueUpdatedAt: baseTs + i,
      urlWebsite: `https://example.invalid/item/${i}`,
      urlVideo: `https://cdn.example.invalid/item-${i}.mp4`,
      urlVideoHd: "",
      urlVideoLow: "",
      urlSubtitle: "",
      isNew: false,
    };
    entries.push({ ...base, id: catalogueEntryId(base) });
  }
  return entries;
}

describe("Phase 4 local CatalogueStore, xz sync, local search & demand-driven enrichment", () => {
  let tempDir: string | undefined;
  let cleanupFns: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanupFns.reverse()) {
      await Promise.allSettled([fn()]);
    }
    cleanupFns = [];
    delete (globalThis as { prisma?: unknown }).prisma;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  for (const backend of backends) {
    it(`25k CatalogueStore parity (<100ms), real xz sync, local search, demand enrichment & availability on ${backend}`, async () => {
      tempDir = mkdtempSync(path.join(tmpdir(), `pingufunk-p4-${backend}-`));
      const sqliteMainPath = path.join(tempDir, "main.sqlite");
      const sqliteCataloguePath = path.join(tempDir, "catalogue.sqlite");

      if (backend === "postgresql") {
        const target = new URL(pgUrl!);
        target.searchParams.set("schema", "p4_catalogue");
        vi.stubEnv("DATABASE_URL", target.href);
        vi.stubEnv("DATABASE_PROVIDER", "postgresql");
      } else {
        vi.stubEnv("DATABASE_URL", `file:${sqliteMainPath}`);
        vi.stubEnv("DATABASE_PROVIDER", "sqlite");
        vi.stubEnv("PINGUFUNK_CATALOGUE_SQLITE_PATH", sqliteCataloguePath);
      }
      vi.stubEnv("DATABASE_URL_FILE", undefined);
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");

      const migration = spawnSync(
        process.execPath,
        [path.resolve("scripts/database-migrate.mjs")],
        { env: process.env, encoding: "utf8", timeout: 30_000 }
      );
      expect(migration.status).toBe(0);

      vi.resetModules();
      delete (globalThis as { prisma?: unknown }).prisma;

      const { prisma } = await import("@/lib/db");
      const { getCatalogueStore, resetCatalogueStore } = await import("@/catalogue/store");
      const { syncLocalCatalogue } = await import("@/catalogue/sync");
      const { queryContent } = await import("@/orchestration/content-search");
      const { replaceSonarrSnapshot, replaceRadarrSnapshot } = await import("@/inventory/store");
      const { warmWantedInventoryEnrichment } = await import("@/server/enrichment-worker");
      const { computeInventoryAvailability } = await import("@/orchestration/availability");

      cleanupFns.push(async () => {
        vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
        await resetCatalogueStore();
        if (backend === "postgresql") {
          await prisma.$executeRawUnsafe('TRUNCATE TABLE "CatalogueItem", "CatalogueSyncState"');
          await prisma.sourceEnrichment.deleteMany();
          await prisma.arrEpisode.deleteMany();
          await prisma.arrSeries.deleteMany();
          await prisma.arrMovie.deleteMany();
          await prisma.download.deleteMany();
          await prisma.config.deleteMany();
        }
        await prisma.$disconnect();
      });

      const store = getCatalogueStore();

      // --- A4.1: 25,000-row import, concurrent SQLite main-DB write, diff, and <100ms parity search ---
      const rows = makeSynthetic25kCatalogue();
      const replacePromise = store.replaceAll(rows, { etag: '"v1"' });
      if (backend === "sqlite") {
        // Concurrent write on main DB must never block on catalogue.sqlite import.
        await prisma.download.create({
          data: {
            id: "concurrent-check",
            title: "Concurrent Write Check",
            url: "https://cdn.example/test.mp4",
            status: "queued",
            category: "tv",
          },
        });
      }
      const replaced = await replacePromise;
      expect(replaced.itemCount).toBe(25_000);

      // Apply diff adding a brand-new umlaut entry
      const diffEntryBase = {
        channel: "ARD",
        topic: "Tatort",
        title: "Münster-Nacht",
        description: "Neuer Krimi",
        duration: 5300,
        size: 1450 * 1024 * 1024,
        broadcastAt: 1760070000,
        catalogueUpdatedAt: 1760070000,
        urlWebsite: "https://www.ardmediathek.de/video/tatort/muenster-nacht",
        urlVideo: "https://cdn.ard.example/tatort-muenster-nacht.mp4",
        urlVideoHd: "https://cdn.ard.example/tatort-muenster-nacht-hd.mp4",
        urlVideoLow: "",
        urlSubtitle: "",
        isNew: true,
      };
      const diffRes = await store.applyDiff(
        [{ ...diffEntryBase, id: catalogueEntryId(diffEntryBase) }],
        {
          etag: '"d1"',
        }
      );
      expect(diffRes.upsertedCount).toBe(1);
      expect(diffRes.itemCount).toBe(25_001);

      // Umlaut query (<100ms) and ASCII-stripped diacritic query parity on both backends
      const t1 = performance.now();
      const umlautHits = await store.search({
        queries: [{ fields: ["topic", "title"], query: "Münster" }],
        sortBy: "broadcastAt",
        sortOrder: "desc",
        limit: 20,
      });
      const umlautMs = performance.now() - t1;
      expect(umlautMs).toBeLessThan(100);
      expect(umlautHits.map((e) => e.title)).toEqual(["Münster-Nacht", "Münster-Komplott"]);

      const t1b = performance.now();
      const asciiUmlautHits = await store.search({
        queries: [{ fields: ["topic", "title"], query: "Munster" }],
        sortBy: "broadcastAt",
        sortOrder: "desc",
        limit: 20,
      });
      expect(performance.now() - t1b).toBeLessThan(100);
      expect(asciiUmlautHits.map((e) => e.title)).toEqual(["Münster-Nacht", "Münster-Komplott"]);

      const asciiMovieHits = await store.search({
        queries: [{ fields: ["topic", "title"], query: "Black Box Gefahrliche Wahrheit" }],
        limit: 10,
      });
      expect(asciiMovieHits.map((e) => e.title)).toEqual(["Black Box - Gefährliche Wahrheit"]);

      // Hyphen-normalized query (<100ms)
      const t2 = performance.now();
      const hyphenHits = await store.search({
        queries: [{ fields: ["topic", "title"], query: "Schmale Schultern" }],
        sortBy: "broadcastAt",
        sortOrder: "desc",
        limit: 20,
      });
      const hyphenMs = performance.now() - t2;
      expect(hyphenMs).toBeLessThan(100);
      expect(hyphenHits.map((e) => e.title)).toEqual(["Schmale-Schultern"]);

      // Topic-only query sorted by exact-topic relevance first, then broadcastAt desc
      const topicHits = await store.search({
        queries: [{ fields: ["topic"], query: "Tatort" }],
        sortBy: "broadcastAt",
        sortOrder: "desc",
        limit: 10,
      });
      expect(topicHits.map((e) => e.title)).toEqual([
        "Münster-Nacht",
        "Grauroter Morgen",
        "Schmale-Schultern",
        "Ganz normale Jobs",
      ]);

      // Cycle 2 regression: German stopword-containing titles must match on BOTH SQLite and PG 18
      // and PG 18 must use the CatalogueItem_fts_idx GIN index rather than a Seq Scan.
      const stopwordHit1 = await store.search({
        queries: [{ fields: ["topic", "title"], query: "Der Kriminalist" }],
        limit: 10,
      });
      expect(stopwordHit1.map((e) => e.title)).toEqual(["Schottys Kampf"]);
      const stopwordHit2 = await store.search({
        queries: [{ fields: ["topic", "title"], query: "Die Sendung mit der Maus" }],
        limit: 10,
      });
      expect(stopwordHit2.map((e) => e.title)).toEqual(["Lach- und Sachgeschichten"]);
      // R2.2a: Full SQLite <-> PostgreSQL 18 search parity (0 extensions, stopword-free, ß/accents/digraphs,
      // punctuation-free tokens, German compound suffixes, short-title relevance, and description search).
      expect(
        (
          await store.search({
            queries: [{ fields: ["topic", "title"], query: "strasse" }],
            limit: 10,
          })
        ).map((e) => e.title)
      ).toEqual(["Die Straße nach München"]);
      expect(
        (
          await store.search({
            queries: [{ fields: ["topic", "title"], query: "Muenchen" }],
            limit: 10,
          })
        ).map((e) => e.title)
      ).toEqual(["Die Straße nach München"]);
      expect(
        (
          await store.search({
            queries: [{ fields: ["topic", "title"], query: "Cafe" }],
            limit: 10,
          })
        ).map((e) => e.title)
      ).toEqual(["Café Amélie"]);
      expect(
        (
          await store.search({
            queries: [{ fields: ["topic", "title"], query: "Amelie" }],
            limit: 10,
          })
        ).map((e) => e.title)
      ).toEqual(["Café Amélie"]);
      // Stopword-only titles placed beyond newest 600 rows MUST match via stopword-free index.
      expect(
        (
          await store.search({
            queries: [{ fields: ["topic", "title"], query: "Unter uns" }],
            limit: 10,
          })
        ).map((e) => e.topic)
      ).toEqual(["Unter uns"]);
      expect(
        (
          await store.search({
            queries: [{ fields: ["topic", "title"], query: "Es" }],
            limit: 10,
          })
        )[0]?.title
      ).toBe("Es");
      expect(
        (
          await store.search({
            queries: [{ fields: ["topic", "title"], query: "Wir" }],
            limit: 10,
          })
        )[0]?.topic
      ).toBe("Wir");
      // Punctuation-free joined tokens ("heuteshow" -> "heute-show", "mash" -> "M.A.S.H.")
      expect(
        (
          await store.search({
            queries: [{ fields: ["topic", "title"], query: "heuteshow" }],
            limit: 10,
          })
        ).map((e) => e.topic)
      ).toEqual(["heute-show"]);
      expect(
        (
          await store.search({
            queries: [{ fields: ["topic", "title"], query: "mash" }],
            limit: 10,
          })
        ).map((e) => e.topic)
      ).toEqual(["M.A.S.H."]);
      // German compound suffix subtoken ("Reiniger" -> "Der Tatortreiniger")
      expect(
        (
          await store.search({
            queries: [{ fields: ["topic", "title"], query: "Reiniger" }],
            limit: 10,
          })
        ).map((e) => e.topic)
      ).toEqual(["Der Tatortreiniger"]);
      // Short titles ("M", "24") ranked ahead of 24k newer "Magazin ..." / "240 Minuten ..." prefix hits!
      expect(
        (
          await store.search({
            queries: [{ fields: ["topic", "title"], query: "M" }],
            sortBy: "broadcastAt",
            sortOrder: "desc",
            limit: 10,
          })
        )[0]?.title
      ).toBe("M");
      expect(
        (
          await store.search({
            queries: [{ fields: ["topic", "title"], query: "24" }],
            sortBy: "broadcastAt",
            sortOrder: "desc",
            limit: 10,
          })
        )[0]?.topic
      ).toBe("24");
      // Description-only field search hits dedicated description index and supports umlaut/digraph folding.
      expect(
        (
          await store.search({
            queries: [{ fields: ["description"], query: "Christian Berkel" }],
            limit: 10,
          })
        ).map((e) => e.title)
      ).toEqual(["Schottys Kampf"]);
      expect(
        (
          await store.search({
            queries: [{ fields: ["description"], query: "Goettingen" }],
            limit: 10,
          })
        ).map((e) => e.title)
      ).toEqual(["Café Amélie"]);

      if (backend === "postgresql") {
        const planRows = await prisma.$queryRawUnsafe<Array<{ "QUERY PLAN": string }>>(
          `EXPLAIN SELECT "id" FROM "CatalogueItem" WHERE to_tsvector('simple', "searchText") @@ to_tsquery('simple', 'unter:* & uns:*')`
        );
        const planText = planRows.map((row) => row["QUERY PLAN"]).join("\n");
        expect(planText).toContain("CatalogueItem_fts_idx");

        const descPlanRows = await prisma.$queryRawUnsafe<Array<{ "QUERY PLAN": string }>>(
          `EXPLAIN SELECT "id" FROM "CatalogueItem" WHERE to_tsvector('simple', "descriptionSearch") @@ to_tsquery('simple', 'christian:* & berkel:*')`
        );
        const descPlanText = descPlanRows.map((row) => row["QUERY PLAN"]).join("\n");
        expect(descPlanText).toContain("CatalogueItem_description_fts_idx");

        // P2.1: Exact lookup for HD/SD/Low URLs + empty/fragment short-circuit + EXPLAIN index scan on 25k rows.
        expect(await store.findDownloadMetadataByVideoUrl("")).toBeNull();
        expect(await store.findDownloadMetadataByVideoUrl("#rundfunkarr-height=720")).toBeNull();
        const hdMeta = await store.findDownloadMetadataByVideoUrl(
          "https://cdn.ard.example/tatort-muenster-nacht-hd.mp4#rundfunkarr-height=1080"
        );
        expect(hdMeta).toMatchObject({ channel: "ARD", broadcastAt: 1760070000 });
        const sdMeta = await store.findDownloadMetadataByVideoUrl(
          "https://cdn.ard.example/tatort-muenster-nacht.mp4"
        );
        expect(sdMeta).toMatchObject({ channel: "ARD", broadcastAt: 1760070000 });

        await prisma.$executeRawUnsafe('ANALYZE "CatalogueItem"');
        const bareUrl = "https://cdn.ard.example/tatort-muenster-nacht-hd.mp4";
        const [urlPlanRow] = await prisma.$queryRaw<Array<{ "QUERY PLAN": unknown }>>`
          EXPLAIN (FORMAT JSON)
          SELECT "urlSubtitle", "channel", "broadcastAt"
          FROM "CatalogueItem"
          WHERE ("urlVideoHd" <> '' AND md5("urlVideoHd") = md5(${bareUrl}) AND "urlVideoHd" = ${bareUrl})
             OR ("urlVideo" <> '' AND md5("urlVideo") = md5(${bareUrl}) AND "urlVideo" = ${bareUrl})
             OR ("urlVideoLow" <> '' AND md5("urlVideoLow") = md5(${bareUrl}) AND "urlVideoLow" = ${bareUrl})
          ORDER BY CASE WHEN "urlSubtitle" <> '' THEN 0 ELSE 1 END, "broadcastAt" DESC, "id" ASC
          LIMIT 1
        `;
        const urlPlanJson = JSON.stringify(urlPlanRow?.["QUERY PLAN"] ?? "");
        expect(urlPlanJson).toContain("CatalogueItem_urlVideoHd_md5_idx");
        expect(urlPlanJson).toContain("CatalogueItem_urlVideo_md5_idx");
        expect(urlPlanJson).toContain("CatalogueItem_urlVideoLow_md5_idx");
        expect(urlPlanJson).not.toContain('"Seq Scan"');
      } else {
        expect(await store.findDownloadMetadataByVideoUrl("")).toBeNull();
        expect(await store.findDownloadMetadataByVideoUrl("#rundfunkarr-height=720")).toBeNull();
        expect(
          await store.findDownloadMetadataByVideoUrl(
            "https://cdn.ard.example/tatort-muenster-nacht-hd.mp4#rundfunkarr-height=1080"
          )
        ).toMatchObject({ channel: "ARD", broadcastAt: 1760070000 });
      }

      // SQLite corrupt-file recovery and legacy remove_diacritics=0 FTS5 auto-upgrade
      if (backend === "sqlite") {
        const { DatabaseSync } = await import("node:sqlite");
        const { SqliteCatalogueStore } = await import("@/catalogue/store-sqlite");
        const legacyPath = path.join(tempDir, "legacy-fts.sqlite");
        const legacyDb = new DatabaseSync(legacyPath);
        legacyDb.exec(`
          CREATE TABLE items (
            id TEXT PRIMARY KEY NOT NULL, channel TEXT NOT NULL, topic TEXT NOT NULL,
            title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', duration INTEGER NOT NULL DEFAULT 0,
            size INTEGER NOT NULL DEFAULT 0, broadcast_at INTEGER NOT NULL DEFAULT 0,
            catalogue_updated_at INTEGER NOT NULL DEFAULT 0, url_website TEXT NOT NULL DEFAULT '',
            url_video TEXT NOT NULL DEFAULT '', url_video_hd TEXT NOT NULL DEFAULT '',
            url_video_low TEXT NOT NULL DEFAULT '', url_subtitle TEXT NOT NULL DEFAULT '',
            is_new INTEGER NOT NULL DEFAULT 0
          );
          CREATE VIRTUAL TABLE items_fts USING fts5(
            title, topic, channel, content='items', content_rowid='rowid',
            tokenize='unicode61 remove_diacritics 0'
          );
          INSERT INTO items (id, channel, topic, title) VALUES ('legacy-1', 'ZDF', 'Spielfilm', 'Black Box - Gefährliche Wahrheit');
          INSERT INTO items_fts(items_fts) VALUES('rebuild');
        `);
        legacyDb.close();
        const upgradedStore = new SqliteCatalogueStore(legacyPath);
        const upgradedHits = await upgradedStore.search({
          queries: [{ fields: ["title"], query: "Black Box Gefahrliche Wahrheit" }],
        });
        expect(upgradedHits.map((e) => e.title)).toEqual(["Black Box - Gefährliche Wahrheit"]);
        await upgradedStore.close();

        await store.close();
        writeFileSync(sqliteCataloguePath, "NOT A VALID SQLITE FILE");
        const recoveredStatus = await store.status();
        expect(recoveredStatus.itemCount).toBe(0);
        expect(await prisma.download.count({ where: { id: "concurrent-check" } })).toBe(1);
      }

      // --- A4.2: Real xz full + diff sync with HTTPS 302 redirect & 304 Not Modified ---
      const ardId = Buffer.from("crid://example.invalid/p4/wanted-ep").toString("base64url");
      const fullJson = JSON.stringify({
        Filmliste: ["05.12.2026, 12:00", "05.12.2026, 10:00", "3", "MSearch", "id"],
        X: [
          "ARD",
          "Nordkrimi",
          "Folge 1: Grauroter Morgen",
          "01.12.2019",
          "20:15:00",
          "01:28:00",
          "1400",
          "Alte wiederveröffentlichte Folge",
          "https://cdn-storage.br.de/p4/nordkrimi-720.mp4",
          `https://www.ardmediathek.de/video/nordkrimi/${ardId}`,
          "",
          "",
          "29|nordkrimi-480.mp4",
          "",
          "29|nordkrimi-1080.mp4",
          "",
          "1575231300",
          "",
          "DE",
          "true",
        ],
      }).replace(
        '"X":[',
        '"X":["ARD","Unueberwachte Sendung","Irgendeine Folge","05.12.2026","18:00:00","00:45:00","500","Unmonitored","https://cdn-storage.br.de/p4/unmonitored.mp4","https://www.ardmediathek.de/video/other/ignored","","","","","","","1796490000","","DE","false"],"X":['
      );
      const fullXz = compressXz(fullJson);
      const diffJson = JSON.stringify({
        Filmliste: ["05.12.2026, 13:00", "05.12.2026, 11:00", "3", "MSearch", "id"],
        X: [
          "ARTE.DE",
          "Spielfilm",
          "Winterreise (2022)",
          "05.12.2026",
          "20:15:00",
          "01:35:00",
          "1600",
          "Film",
          "https://cdn.arte.example/123456-001-A_SQ_1_VA-STA_05239876_MP4-2200_AMM.mp4",
          "https://www.arte.tv/de/videos/123456-001-A/winterreise/",
          "",
          "",
          "",
          "",
          "",
          "",
          "1796498100",
          "",
          "DE",
          "true",
        ],
      });
      const diffXz = compressXz(diffJson);

      const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
      const syncFetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url === "https://liste.mediathekview.de/Filmliste-akt.xz") {
          return new Response(null, {
            status: 302,
            headers: { location: "https://mirror.mediathekview.de/Filmliste-akt.xz" },
          });
        }
        if (url === "https://mirror.mediathekview.de/Filmliste-akt.xz") {
          return new Response(new Uint8Array(fullXz), {
            status: 200,
            headers: { etag: '"full-etag-1"' },
          });
        }
        if (url === "https://liste.mediathekview.de/Filmliste-diff.xz") {
          if (headers.get("if-none-match") === '"diff-etag-1"') {
            return new Response(null, { status: 304 });
          }
          return new Response(new Uint8Array(diffXz), {
            status: 200,
            headers: { etag: '"diff-etag-1"' },
          });
        }
        throw new Error(`Unexpected sync fetch: ${url}`);
      });

      const fullSync = await syncLocalCatalogue({
        mode: "full",
        store,
        fetchImpl: syncFetch,
        lookupHost: publicLookup,
        minDurationSeconds: 120,
      });
      expect(fullSync.mode).toBe("full");
      expect(fullSync.itemCount).toBe(2);

      // R2.2b: Geo column (col 18) persisted on SQLite & PG and projected to ApiResultItem.geo.
      const syncedRows = await store.search({
        queries: [{ fields: ["topic"], query: "Nordkrimi" }],
        limit: 5,
      });
      expect(syncedRows[0]?.geo).toBe("DE");
      expect(catalogueEntryToApiItem(syncedRows[0]!).geo).toBe("DE");

      // R2.2b: Scheduled daily full sync keeps If-None-Match; only forceFull: true bypasses it.
      const observedIfNoneMatch: Array<string | null> = [];
      const conditionalFullFetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
        const reqHeaders = new Headers(init?.headers);
        observedIfNoneMatch.push(reqHeaders.get("if-none-match"));
        if (reqHeaders.get("if-none-match") === '"full-etag-1"') {
          return new Response(null, { status: 304 });
        }
        return new Response(new Uint8Array(fullXz), {
          status: 200,
          headers: { etag: '"full-etag-1"' },
        });
      });
      const scheduledFullNotModified = await syncLocalCatalogue({
        mode: "full",
        store,
        fetchImpl: conditionalFullFetch,
        lookupHost: publicLookup,
        minDurationSeconds: 120,
      });
      expect(scheduledFullNotModified.mode).toBe("not_modified");
      const forcedFull = await syncLocalCatalogue({
        mode: "full",
        forceFull: true,
        store,
        fetchImpl: conditionalFullFetch,
        lookupHost: publicLookup,
        minDurationSeconds: 120,
      });
      expect(forcedFull.mode).toBe("full");
      expect(observedIfNoneMatch).toEqual(['"full-etag-1"', null]);

      const diffSync = await syncLocalCatalogue({
        mode: "diff",
        store,
        fetchImpl: syncFetch,
        lookupHost: publicLookup,
        minDurationSeconds: 120,
      });
      expect(diffSync.mode).toBe("diff");
      expect(diffSync.itemCount).toBe(3);

      const statusBefore304 = await store.status();
      await new Promise((r) => setTimeout(r, 15));
      const notModifiedSync = await syncLocalCatalogue({
        mode: "diff",
        store,
        fetchImpl: syncFetch,
        lookupHost: publicLookup,
        minDurationSeconds: 120,
      });
      expect(notModifiedSync.mode).toBe("not_modified");
      const statusAfter304 = await store.status();
      expect(statusAfter304.lastDiffSyncAt).not.toBe(statusBefore304.lastDiffSyncAt);

      // Guard: empty full sync from an upstream mirror must never wipe a populated catalogue
      const emptyXz = compressXz('{"Filmliste":["05.12.2026, 14:00"]}');
      await expect(
        syncLocalCatalogue({
          mode: "full",
          forceFull: true,
          store,
          fetchImpl: vi.fn<typeof globalThis.fetch>(
            async () => new Response(new Uint8Array(emptyXz), { status: 200 })
          ),
          lookupHost: publicLookup,
          minDurationSeconds: 120,
        })
      ).rejects.toThrow("Refusing to replace populated catalogue");
      expect((await store.status()).itemCount).toBe(3);

      // --- A4.3: Local search runs with ZERO calls to mediathekviewweb.de ---
      let ardApiCalls = 0;
      const runtimeFetch = vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = String(input);
        if (url.includes("mediathekviewweb.de")) {
          throw new Error(
            "FORBIDDEN: mediathekviewweb.de must not be called when local catalogue is populated"
          );
        }
        if (url.includes(`api.ardmediathek.de/page-gateway/pages/ard/item/${ardId}`)) {
          ardApiCalls++;
          return Response.json({
            widgets: [
              {
                id: ardId,
                type: "player_ondemand",
                availableTo: "2099-01-01T00:00:00Z",
                mediaCollection: {
                  embedded: {
                    meta: { ovLanguageCode: "deu" },
                    streams: [
                      {
                        kind: "main",
                        media: [
                          {
                            url: "https://cdn-storage.br.de/p4/nordkrimi-1080.mp4",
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
        }
        return new Response("Not Found", { status: 404 });
      });
      vi.stubGlobal("fetch", runtimeFetch);

      const localHits = await queryContent(
        [{ fields: ["topic", "title"], query: "Nordkrimi" }],
        50
      );
      expect(localHits).not.toBeNull();
      expect(localHits).toHaveLength(1);
      expect(localHits![0].title).toBe("Folge 1: Grauroter Morgen");
      expect(localHits![0].url_video_hd).toBe("https://cdn-storage.br.de/p4/nordkrimi-1080.mp4");

      // --- A4.4: Demand-driven enrichment enriches ONLY wanted ArrInventory titles (0 calls for unmonitored) ---
      await replaceSonarrSnapshot([
        {
          series: {
            sonarrId: 10,
            tvdbId: 9001,
            title: "Nordkrimi",
            monitored: true,
            aliases: [],
          },
          episodes: [
            {
              sonarrId: 101,
              seriesId: 10,
              seasonNumber: 1,
              episodeNumber: 1,
              title: "Grauroter Morgen",
              aired: new Date("2019-12-01T19:15:00Z"),
              airedDay: "2019-12-01",
              expectedRuntimeSeconds: 5280,
              monitored: true,
              hasFile: false,
            },
          ],
        },
      ]);
      await replaceRadarrSnapshot([
        {
          tmdbId: 8001,
          radarrId: 20,
          imdbId: "tt8001",
          title: "Winterreise",
          originalTitle: "Winterreise",
          aliases: [],
          year: 2022,
          runtimeMinutes: 95,
          monitored: true,
          hasFile: false,
        },
        {
          tmdbId: 8002,
          radarrId: 21,
          imdbId: null,
          title: "Unauffindbarer Film",
          originalTitle: "Unauffindbarer Film",
          aliases: [],
          year: 2024,
          runtimeMinutes: 90,
          monitored: true,
          hasFile: false,
        },
      ]);

      const warmed = await warmWantedInventoryEnrichment({ store });
      // Only the 2 wanted titles ("Nordkrimi" + "Winterreise") are candidates; "Unueberwachte Sendung" is never touched!
      expect(warmed.candidates).toBe(2);
      expect(warmed.enriched).toBe(2);
      expect(ardApiCalls).toBe(1);

      // Derived availability view reflects ARD 1080p DE, ARTE DE, and "nicht gefunden"
      const availability = await computeInventoryAvailability({ store });
      expect(availability.series).toHaveLength(1);
      expect(availability.series[0]).toMatchObject({
        tvdbId: 9001,
        title: "Nordkrimi",
        status: "available",
      });
      expect(availability.series[0].sources[0]?.label).toBe("ARD 1080p DE");

      const winterMovie = availability.movies.find((m) => m.tmdbId === 8001);
      const missingMovie = availability.movies.find((m) => m.tmdbId === 8002);
      expect(winterMovie?.status).toBe("available");
      expect(winterMovie?.sources[0]?.label).toBe("ARTE DE");
      expect(missingMovie?.status).toBe("not_found");
      expect(missingMovie?.sources).toHaveLength(0);

      // Cycle 2 regression: getSonarrRssMatches in snapshot mode queries aliases via OR (not AND)
      // AND matches against the complete episode list so duplicate titles across owned+missing
      // episodes remain ambiguous instead of mislabeling an already-owned episode.
      const { getSonarrRssMatches } = await import("@/orchestration/sonarr-rss");
      await replaceSonarrSnapshot([
        {
          series: {
            sonarrId: 10,
            tvdbId: 9001,
            title: "Nordkrimi",
            monitored: true,
            aliases: ["Northern Crime Alias"],
          },
          episodes: [
            {
              sonarrId: 101,
              seriesId: 10,
              seasonNumber: 1,
              episodeNumber: 1,
              title: "Grauroter Morgen",
              aired: new Date("2019-12-01T19:15:00Z"),
              airedDay: "2019-12-01",
              expectedRuntimeSeconds: 5280,
              monitored: true,
              hasFile: false,
            },
          ],
        },
      ]);
      const rssMatchesAlias = await getSonarrRssMatches(async () => null);
      expect(rssMatchesAlias).toHaveLength(1);
      expect(rssMatchesAlias[0].episode.episodeNumber).toBe(1);

      // Add an already-owned duplicate-titled S02E01 -> title-only match must now stay ambiguous (0 matches)
      await replaceSonarrSnapshot([
        {
          series: {
            sonarrId: 10,
            tvdbId: 9001,
            title: "Nordkrimi",
            monitored: true,
            aliases: ["Northern Crime Alias"],
          },
          episodes: [
            {
              sonarrId: 101,
              seriesId: 10,
              seasonNumber: 1,
              episodeNumber: 1,
              title: "Grauroter Morgen",
              aired: new Date("2019-12-01T19:15:00Z"),
              airedDay: "2019-12-01",
              expectedRuntimeSeconds: 5280,
              monitored: true,
              hasFile: true,
            },
            {
              sonarrId: 102,
              seriesId: 10,
              seasonNumber: 2,
              episodeNumber: 1,
              title: "Grauroter Morgen",
              aired: new Date("2020-12-01T19:15:00Z"),
              airedDay: "2020-12-01",
              expectedRuntimeSeconds: 5280,
              monitored: true,
              hasFile: false,
            },
          ],
        },
      ]);
      const rssMatchesAmbiguous = await getSonarrRssMatches(async () => null);
      expect(rssMatchesAmbiguous).toHaveLength(0);

      // Regression: full-sync rows share one `catalogueUpdatedAt` header timestamp -> ordering must
      // break ties by `broadcastAt DESC` (never random SHA-256 `id`) and `getSonarrRssMatches` with
      // pre-fetched `rssWindowItems` must match late-alphabet year-based series (`Tatort S2026E28`)
      // immediately in memory without alphabetical starvation.
      const sharedHeaderTs = 1_797_801_000;
      const tieEntries = [
        {
          channel: "ARD",
          topic: "Tatort",
          title: "Archiv-Clip 2012",
          description: "",
          duration: 600,
          size: 50_000_000,
          broadcastAt: 1_344_124_800,
          catalogueUpdatedAt: sharedHeaderTs,
          urlWebsite: "https://www.ardmediathek.de/video/tatort/archiv-2012",
          urlVideo: "https://cdn.ard.example/tatort-archiv-2012.mp4",
          urlVideoHd: "",
          urlVideoLow: "",
          urlSubtitle: "",
          isNew: false,
        },
        {
          channel: "HR",
          topic: "Tatort",
          title: "Murot und das Gespenst",
          description: "",
          duration: 5340,
          size: 1_500_000_000,
          broadcastAt: 1_797_796_500,
          catalogueUpdatedAt: sharedHeaderTs,
          urlWebsite: "https://www.ardmediathek.de/video/tatort/murot-gespenst",
          urlVideo: "https://cdn.ard.example/tatort-murot-720.mp4",
          urlVideoHd: "https://cdn.ard.example/tatort-murot-1080.mp4",
          urlVideoLow: "",
          urlSubtitle: "",
          isNew: false,
        },
        {
          channel: "HR",
          topic: "Tatort",
          title: "4 Finger",
          description: "",
          duration: 5280,
          size: 1_400_000_000,
          broadcastAt: 1_795_377_300,
          catalogueUpdatedAt: sharedHeaderTs,
          urlWebsite: "https://www.ardmediathek.de/video/tatort/4-finger",
          urlVideo: "https://cdn.ard.example/tatort-4-finger-720.mp4",
          urlVideoHd: "https://cdn.ard.example/tatort-4-finger-1080.mp4",
          urlVideoLow: "",
          urlSubtitle: "",
          isNew: false,
        },
      ].map((row) => ({ ...row, id: catalogueEntryId(row) }));
      await store.applyDiff(tieEntries, { etag: '"tie-test"' });

      const tieSortedByCatalogueUpdatedAt = await store.search({
        queries: [{ fields: ["topic"], query: "Tatort" }],
        sortBy: "catalogueUpdatedAt",
        sortOrder: "desc",
        limit: 3,
      });
      expect(tieSortedByCatalogueUpdatedAt.map((e) => e.title)).toEqual([
        "Murot und das Gespenst",
        "4 Finger",
        "Archiv-Clip 2012",
      ]);

      const defaultSortedQuery = await queryContent([{ fields: ["topic"], query: "Tatort" }], 2);
      expect(defaultSortedQuery?.map((e) => e.title)).toEqual([
        "Murot und das Gespenst",
        "4 Finger",
      ]);

      // Populate 15 earlier alphabetical series plus Tatort at the end, then verify Phase A
      // matches Tatort S2026E28 directly from `rssWindowItems` in memory.
      const manySeries = [
        ...Array.from({ length: 15 }, (_, idx) => ({
          series: {
            sonarrId: 200 + idx,
            tvdbId: 70_000 + idx,
            title: `Alpha Serie ${String(idx).padStart(2, "0")}`,
            monitored: true,
            aliases: [],
          },
          episodes: [
            {
              sonarrId: 20_000 + idx,
              seriesId: 200 + idx,
              seasonNumber: 1,
              episodeNumber: 1,
              title: `Folge ${idx}`,
              aired: new Date("2020-01-01T20:00:00Z"),
              airedDay: "2020-01-01",
              expectedRuntimeSeconds: 2700,
              monitored: true,
              hasFile: false,
            },
          ],
        })),
        {
          series: {
            sonarrId: 832,
            tvdbId: 83214,
            title: "Tatort",
            monitored: true,
            aliases: [],
          },
          episodes: [
            {
              sonarrId: 83228,
              seriesId: 832,
              seasonNumber: 2026,
              episodeNumber: 28,
              title: "Murot und das Gespenst",
              aired: new Date("2026-12-20T19:15:00Z"),
              airedDay: "2026-12-20",
              expectedRuntimeSeconds: 5340,
              monitored: true,
              hasFile: false,
            },
          ],
        },
      ];
      await replaceSonarrSnapshot(manySeries);
      const windowItems = tieEntries.map(catalogueEntryToApiItem);
      const { HttpRequestBudget } = await import("@/lib/fetch-retry");
      const windowMatches = await getSonarrRssMatches(
        async () => null,
        new HttpRequestBudget(6, 2_000),
        windowItems
      );
      expect(
        windowMatches.some(
          (m) =>
            m.tvdbId === 83214 && m.episode.seasonNumber === 2026 && m.episode.episodeNumber === 28
        )
      ).toBe(true);

      // Cycle 3 regression: partial SRF outage keeps local MediathekView queryContent() available
      await prisma.config.createMany({
        data: [
          { key: "provider.srf.enabled", value: "true" },
          { key: "api.srgssr.consumerKey", value: "synthetic-key" },
          { key: "api.srgssr.consumerSecret", value: "synthetic-secret" },
        ],
      });
      const { clearSettingsCache } = await import("@/lib/settings");
      clearSettingsCache();
      const partialSrfHits = await queryContent(
        [{ fields: ["topic", "title"], query: "Nordkrimi" }],
        50
      );
      expect(partialSrfHits).not.toBeNull();
      expect(partialSrfHits).toHaveLength(1);
      await prisma.config.deleteMany({
        where: {
          key: {
            in: ["provider.srf.enabled", "api.srgssr.consumerKey", "api.srgssr.consumerSecret"],
          },
        },
      });
      clearSettingsCache();

      // Cycle 3 regression: aborted mid-stream replaceAll never leaves orphaned rows on retry (SQLite + PG 18)
      const orphanBase = {
        channel: "ARD",
        topic: "AbortedTopic",
        title: "Orphaned Entry",
        description: "",
        duration: 600,
        size: 100,
        broadcastAt: 1760099999,
        catalogueUpdatedAt: 1760099999,
        urlWebsite: "https://example.invalid/orphan",
        urlVideo: "https://cdn.example.invalid/orphan.mp4",
        urlVideoHd: "",
        urlVideoLow: "",
        urlSubtitle: "",
        isNew: false,
      };
      const survivorBase = {
        ...orphanBase,
        topic: "SurvivorTopic",
        title: "Clean Survivor",
        urlVideo: "https://cdn.example.invalid/survivor.mp4",
      };
      async function* failingBatchStream(): AsyncIterable<CatalogueEntry> {
        // Emit >1500 entries so PG flushes at least one batch before aborting.
        yield { ...orphanBase, id: catalogueEntryId(orphanBase) };
        for (let i = 0; i < 1_505; i++) {
          const filler = {
            ...orphanBase,
            title: `Aborted Filler ${i}`,
            urlVideo: `https://cdn.example.invalid/aborted-${i}.mp4`,
          };
          yield { ...filler, id: catalogueEntryId(filler) };
        }
        throw new Error("Simulated mid-stream mirror disconnect");
      }
      await expect(store.replaceAll(failingBatchStream())).rejects.toThrow("Simulated mid-stream");
      const recovered = await store.replaceAll([
        { ...survivorBase, id: catalogueEntryId(survivorBase) },
      ]);
      expect(recovered.itemCount).toBe(1);
      expect(
        await store.search({ queries: [{ fields: ["topic"], query: "AbortedTopic" }] })
      ).toEqual([]);
      expect(
        (await store.search({ queries: [{ fields: ["topic"], query: "SurvivorTopic" }] })).map(
          (e) => e.title
        )
      ).toEqual(["Clean Survivor"]);

      // E1.1 parity: out-of-INT4 epoch/duration, non-finite size, and NUL bytes normalize identically on SQLite + PG
      const boundaryBase = {
        ...survivorBase,
        topic: "BoundaryTopic",
        title: "PG Safe\u0000Title",
        description: "Clean\u0000Desc",
        duration: 9_999_999_999,
        size: Number.POSITIVE_INFINITY,
        broadcastAt: 7_414_292_700,
        catalogueUpdatedAt: 7_414_292_700,
        urlVideo: "https://cdn.example.invalid/boundary.mp4",
      };
      const boundaryResult = await store.replaceAll([
        { ...boundaryBase, id: catalogueEntryId(boundaryBase) },
      ]);
      expect(boundaryResult.itemCount).toBe(1);
      const boundaryRows = await store.search({
        queries: [{ fields: ["topic"], query: "BoundaryTopic" }],
      });
      expect(boundaryRows).toHaveLength(1);
      expect(boundaryRows[0]).toMatchObject({
        title: "PG SafeTitle",
        description: "CleanDesc",
        duration: 2_147_483_647,
        size: 0,
        broadcastAt: 0,
        catalogueUpdatedAt: 0,
      });

      // E1.1 parity: field-scoped `topic` search survives >fetchLimit title-only noise, and
      // findDownloadMetadataByVideoUrl deterministically prefers subtitles + newest broadcastAt via video URL indexes.
      const sharedVideoUrl = "https://cdn.example.invalid/shared-lookup-1080.mp4";
      const scopedRows: CatalogueEntry[] = [
        ...Array.from({ length: 240 }, (_, idx) => {
          const filler = {
            ...survivorBase,
            topic: `AndereSendung ${idx}`,
            title: `Fokuswort Beitrag ${idx}`,
            broadcastAt: 1_760_200_000 + idx,
            catalogueUpdatedAt: 1_760_200_000 + idx,
            urlVideo: `https://cdn.example.invalid/noise-${idx}.mp4`,
          };
          return { ...filler, id: catalogueEntryId(filler) };
        }),
        ...(() => {
          const target = {
            ...survivorBase,
            topic: "Fokuswort Magazin",
            title: "Aktuelle Ausgabe",
            broadcastAt: 1_760_100_000,
            catalogueUpdatedAt: 1_760_100_000,
            urlVideo: "https://cdn.example.invalid/fokuswort-target.mp4",
          };
          const noSubNewer = {
            ...survivorBase,
            channel: "ZDF",
            topic: "LookupTest",
            title: "Ohne Untertitel Neuer",
            broadcastAt: 1_760_300_500,
            catalogueUpdatedAt: 1_760_300_500,
            urlVideo: "https://cdn.example.invalid/lookup-a.mp4",
            urlVideoHd: sharedVideoUrl,
            urlSubtitle: "",
          };
          const withSubOlder = {
            ...survivorBase,
            channel: "ARD",
            topic: "LookupTest",
            title: "Mit Untertitel Aelter",
            broadcastAt: 1_760_300_100,
            catalogueUpdatedAt: 1_760_300_100,
            urlVideo: "https://cdn.example.invalid/lookup-b.mp4",
            urlVideoHd: sharedVideoUrl,
            urlSubtitle: "https://cdn.example.invalid/sub-older.vtt",
          };
          const withSubNewer = {
            ...survivorBase,
            channel: "BR",
            topic: "LookupTest",
            title: "Mit Untertitel Neuer",
            broadcastAt: 1_760_300_400,
            catalogueUpdatedAt: 1_760_300_400,
            urlVideo: "https://cdn.example.invalid/lookup-c.mp4",
            urlVideoHd: sharedVideoUrl,
            urlSubtitle: "https://cdn.example.invalid/sub-newer.vtt",
          };
          return [target, noSubNewer, withSubOlder, withSubNewer].map((row) => ({
            ...row,
            id: catalogueEntryId(row),
          }));
        })(),
      ];
      await store.replaceAll(scopedRows);
      const topicScoped = await store.search({
        queries: [{ fields: ["topic"], query: "Fokuswort" }],
        limit: 5,
      });
      expect(topicScoped.map((row) => row.title)).toEqual(["Aktuelle Ausgabe"]);

      const lookupMeta = await store.findDownloadMetadataByVideoUrl(`${sharedVideoUrl}#1080p`);
      expect(lookupMeta).toEqual({
        urlSubtitle: "https://cdn.example.invalid/sub-newer.vtt",
        channel: "BR",
        broadcastAt: 1_760_300_400,
        topic: "LookupTest",
        title: "Mit Untertitel Neuer",
      });

      if (backend === "postgresql") {
        const pgIndexes = await prisma.$queryRaw<Array<{ indexname: string }>>`
          SELECT indexname FROM pg_indexes
          WHERE schemaname = current_schema() AND tablename = 'CatalogueItem'
        `;
        const names = new Set(pgIndexes.map((row) => row.indexname));
        expect(names.has("CatalogueItem_urlVideoHd_md5_idx")).toBe(true);
        expect(names.has("CatalogueItem_urlVideo_md5_idx")).toBe(true);
        expect(names.has("CatalogueItem_urlVideoLow_md5_idx")).toBe(true);
        expect(names.has("CatalogueItem_urlVideoHd_idx")).toBe(false);
        expect(names.has("CatalogueItem_channel_topic_idx")).toBe(false);
      } else {
        const { DatabaseSync } = await import("node:sqlite");
        const checkDb = new DatabaseSync(sqliteCataloguePath, { readOnly: true });
        try {
          const sqliteIndexes = checkDb
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'items'")
            .all() as Array<{ name: string }>;
          const names = new Set(sqliteIndexes.map((row) => row.name));
          expect(names.has("items_url_video_hd_idx")).toBe(true);
          expect(names.has("items_url_video_idx")).toBe(true);
          expect(names.has("items_url_video_low_idx")).toBe(true);
        } finally {
          checkDb.close();
        }
      }

      // P2.2 + R2.2b: Unchanged rows keep original catalogueUpdatedAt on BOTH SQLite and PG
      // (identical recent({ sortBy: "catalogueUpdatedAt" }) order); PG also verifies HOT updates.
      const readHotUpdates = async (): Promise<number> => {
        await prisma.$queryRawUnsafe("SELECT pg_stat_force_next_flush()::text");
        await prisma.$queryRawUnsafe("SELECT pg_stat_clear_snapshot()::text");
        const [stat] = await prisma.$queryRaw<Array<{ hot: bigint }>>`
          SELECT COALESCE(n_tup_hot_upd, 0)::bigint AS hot
          FROM pg_stat_user_tables
          WHERE schemaname = current_schema() AND relname = 'CatalogueItem'
        `;
        return Number(stat?.hot ?? 0);
      };

      const unchangedBase = {
        channel: "ARD",
        topic: "HOT-Test",
        title: "Unveraenderter Beitrag",
        description: "Beschreibung v1",
        duration: 1800,
        size: 500 * 1024 * 1024,
        broadcastAt: 1_760_400_000,
        catalogueUpdatedAt: 1_760_400_100,
        urlWebsite: "https://www.ardmediathek.de/video/hot-unchanged",
        urlVideo: "https://cdn.example.invalid/hot-unchanged.mp4",
        urlVideoHd: "https://cdn.example.invalid/hot-unchanged-hd.mp4",
        urlVideoLow: "",
        urlSubtitle: "",
        geo: "DE-AT-CH",
        isNew: false,
      };
      const changedBase = {
        ...unchangedBase,
        title: "Geaenderter Beitrag",
        urlWebsite: "https://www.ardmediathek.de/video/hot-changed",
        urlVideo: "https://cdn.example.invalid/hot-changed.mp4",
        urlVideoHd: "https://cdn.example.invalid/hot-changed-hd.mp4",
      };
      const removedBase = {
        ...unchangedBase,
        title: "Entfernter Beitrag",
        urlWebsite: "https://www.ardmediathek.de/video/hot-removed",
        urlVideo: "https://cdn.example.invalid/hot-removed.mp4",
        urlVideoHd: "",
      };
      const unchangedRow: CatalogueEntry = {
        ...unchangedBase,
        id: catalogueEntryId(unchangedBase),
      };
      const changedRow: CatalogueEntry = { ...changedBase, id: catalogueEntryId(changedBase) };
      const removedRow: CatalogueEntry = { ...removedBase, id: catalogueEntryId(removedBase) };

      await store.replaceAll([unchangedRow, changedRow, removedRow]);
      const hotBefore = backend === "postgresql" ? await readHotUpdates() : 0;

      const nextHeaderTs = 1_760_500_999;
      await store.replaceAll([
        { ...unchangedRow, catalogueUpdatedAt: nextHeaderTs },
        {
          ...changedRow,
          description: "Beschreibung v2 geaendert",
          catalogueUpdatedAt: nextHeaderTs,
        },
      ]);

      const recentByUpdated = await store.recent({ sortBy: "catalogueUpdatedAt", limit: 10 });
      expect(recentByUpdated).toHaveLength(2);
      expect(recentByUpdated[0]).toMatchObject({
        id: changedRow.id,
        description: "Beschreibung v2 geaendert",
        catalogueUpdatedAt: nextHeaderTs,
        geo: "DE-AT-CH",
      });
      expect(recentByUpdated[1]).toMatchObject({
        id: unchangedRow.id,
        catalogueUpdatedAt: 1_760_400_100,
        geo: "DE-AT-CH",
      });

      if (backend === "postgresql") {
        let hotAfter = await readHotUpdates();
        for (let attempt = 0; attempt < 25 && hotAfter <= hotBefore; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          hotAfter = await readHotUpdates();
        }
        expect(hotAfter).toBeGreaterThan(hotBefore);
      }

      // Read-only mode guard: PINGUFUNK_WRITES_ENABLED=0 performs zero writes and creates no missing SQLite file
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
      const skippedWarm = await warmWantedInventoryEnrichment({ store });
      expect(skippedWarm).toEqual({ candidates: 0, enriched: 0 });
      const skippedSync = await syncLocalCatalogue({ mode: "diff", store });
      expect(skippedSync.mode).toBe("skipped");
      await expect(store.touchSyncTimestamp("diff")).rejects.toThrow("writes are disabled");
      if (backend === "sqlite") {
        const { SqliteCatalogueStore } = await import("@/catalogue/store-sqlite");
        const absentPath = path.join(tempDir, "never-created.sqlite");
        const roStore = new SqliteCatalogueStore(absentPath);
        const roStatus = await roStore.status();
        expect(roStatus.itemCount).toBe(0);
        expect(existsSync(absentPath)).toBe(false);
        await roStore.close();
      }
    }, 60_000);
  }
});
