import { expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ApiResultItem } from "../../src/types";
import { mp4RangeResponse, syntheticMp4 } from "../fixtures/mp4";
import { selectedTestBackends } from "./backend-selection";

const pgUrl = process.env.PINGUFUNK_TEST_DATABASE_URL;

for (const provider of selectedTestBackends()) {
  it(`persists SourceEnrichment facts across restarts with zero repeat broadcaster API calls on ${provider}`, async () => {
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
    const ardSubVtt = "https://api.ardmediathek.de/subtitle/synthetic/persist-de.vtt";
    const ardSubEbutt = "https://api.ardmediathek.de/subtitle/synthetic/persist-de.xml";
    const ardHlsId = Buffer.from("crid://ard.de/synthetic/persist-hls").toString("base64url");
    const ardHlsUrl = "https://br-hls.ard-mcdn.de/synthetic/persist-master.m3u8";
    const ardTokenId = Buffer.from("crid://ard.de/synthetic/persist-token").toString("base64url");
    const ardTokenFilmlisteUrl =
      "https://cdn-storage.br.de/synthetic/rotated-token-1080.mp4?edition=standard&token=filmliste-v1";
    const ardTokenGatewayUrl =
      "https://cdn-storage.br.de/synthetic/rotated-token-1080.mp4?edition=standard&token=gateway-v2";
    const ardMp4FallbackId = Buffer.from("crid://ard.de/synthetic/persist-mp4-fallback").toString(
      "base64url"
    );
    const ardMp4FallbackUrl =
      "https://ctv-videos.daserste.de/synthetic/undeclared-1080.mp4?token=filmliste-v1";
    const ardMp4FallbackGatewayUrl =
      "https://ctv-videos.daserste.de/synthetic/undeclared-1080.mp4?token=gateway-v2";
    const ardMp4FallbackBytes = syntheticMp4(1920, 1080, ["deu"]);
    const ardHlsMaster = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="de",NAME="Deutsch",DEFAULT=YES,URI="https://br-hls.ard-mcdn.de/synthetic/de.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="en",NAME="Originalton",URI="https://br-hls.ard-mcdn.de/synthetic/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=4900000,RESOLUTION=1920x1080,AUDIO="aud"
https://br-hls.ard-mcdn.de/synthetic/v1080.m3u8
`;
    let apiCalls = 0;
    let mp4RangeCalls = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input, init) => {
        const href = String(input);
        if (href === ardHlsUrl) {
          return new Response(ardHlsMaster, { status: 200 });
        }
        if (href.startsWith("https://ctv-videos.daserste.de/synthetic/undeclared-1080.mp4")) {
          mp4RangeCalls++;
          return mp4RangeResponse(ardMp4FallbackBytes, init!);
        }
        apiCalls++;
        if (href.includes(ardTokenId)) {
          return Response.json({
            widgets: [
              {
                id: ardTokenId,
                type: "player_ondemand",
                blockedByLoginOnly: false,
                blockedByFsk: false,
                geoblocked: false,
                availableTo: "2099-04-01T00:00:00Z",
                mediaCollection: {
                  embedded: {
                    meta: { ovLanguageCode: "deu" },
                    subtitles: [],
                    streams: [
                      {
                        kind: "main",
                        media: [
                          {
                            url: ardTokenGatewayUrl,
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
        if (href.includes(ardMp4FallbackId)) {
          return Response.json({
            widgets: [
              {
                id: ardMp4FallbackId,
                type: "player_ondemand",
                blockedByLoginOnly: false,
                blockedByFsk: false,
                geoblocked: false,
                availableTo: "2099-05-01T00:00:00Z",
                mediaCollection: {
                  embedded: {
                    meta: { ovLanguageCode: "deu" },
                    subtitles: [],
                    streams: [
                      {
                        kind: "main",
                        media: [
                          {
                            url: ardMp4FallbackGatewayUrl,
                            mimeType: "video/mp4",
                            audios: [],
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
        if (href.includes(ardHlsId)) {
          return Response.json({
            widgets: [
              {
                id: ardHlsId,
                type: "player_ondemand",
                blockedByLoginOnly: false,
                blockedByFsk: false,
                geoblocked: false,
                availableTo: "2099-03-01T00:00:00Z",
                mediaCollection: {
                  embedded: {
                    meta: { ovLanguageCode: "eng" },
                    subtitles: [
                      {
                        kind: "normal",
                        languageCode: "deu",
                        sources: [{ kind: "ebutt", url: ardSubEbutt }],
                      },
                    ],
                    streams: [
                      {
                        kind: "main",
                        media: [
                          {
                            url: ardHlsUrl,
                            mimeType: "application/vnd.apple.mpegurl",
                            // Multi-audio HLS entry without single-audio Page-Gateway declaration:
                            // falls back to HLS manifest inspection and persisted SourceEnrichment verification.
                            audios: [
                              { kind: "standard", languageCode: "deu" },
                              { kind: "standard", languageCode: "eng" },
                            ],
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
                  subtitles: [
                    {
                      kind: "hoh",
                      languageCode: "deu",
                      sources: [
                        { kind: "ebutt", url: ardSubEbutt },
                        { kind: "webvtt", url: ardSubVtt },
                      ],
                    },
                  ],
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
    const { setHostLookupImplementationForTests } = await import("../../src/lib/ip-safety");
    setHostLookupImplementationForTests(async () => [{ address: "93.184.216.34", family: 4 }]);
    const {
      enrichSourceAudio,
      clearEnrichmentMemoryState,
      mediaSourceIdentity,
      resolveSourceStream,
    } = await import("../../src/sources/registry");

    try {
      // 1. First enrichment fetches ARD API and persists SourceEnrichment row incl. structured subtitles
      const first = (await enrichSourceAudio([item])).get(item)!;
      expect(apiCalls).toBe(1);
      expect(first[0]).toMatchObject({
        audioLanguage: "de",
        subtitleLanguage: "de",
        subtitleLanguages: ["de"],
        sourceSubtitleTracks: [
          { url: ardSubVtt, language: "deu", format: "vtt", hearingImpaired: true },
        ],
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
        subtitleLanguages: ["de"],
        sourceSubtitleTracks: [
          { url: ardSubVtt, language: "deu", format: "vtt", hearingImpaired: true },
        ],
        sourceVideoDimensions: [{ url: rotatedItem.url_video_hd, width: 1920, height: 1080 }],
      });

      // 2b. F1.1: Pure ARD HLS item persists resolution, bandwidthBps, subtitles in SourceEnrichment
      const ardHlsItem: ApiResultItem = {
        ...item,
        url_website: `https://www.ardmediathek.de/video/${ardHlsId}`,
        url_video_hd: ardHlsUrl,
        url_video: "",
        url_video_low: "",
      };
      const ardHlsEnriched = (await enrichSourceAudio([ardHlsItem])).get(ardHlsItem)!;
      expect(ardHlsEnriched).toHaveLength(1);
      expect(ardHlsEnriched[0]).toMatchObject({
        audioLanguage: "de",
        bandwidthBps: 4_900_000,
        sourceVideoDimensions: [{ url: ardHlsUrl, width: 1920, height: 1080 }],
        sourceSubtitleTracks: [{ url: ardSubEbutt, language: "deu", format: "ttml" }],
      });
      const { getStoredEnrichment: readStoredArd } =
        await import("../../src/sources/enrichment-store");
      const storedArdHls = await readStoredArd(ardHlsUrl);
      expect(storedArdHls).toMatchObject({
        sourceModule: "ard",
        audioLanguage: "de",
        audioDescription: false,
        signLanguage: false,
        width: 1920,
        height: 1080,
        status: "ok",
      });
      const ardHlsResolved = await resolveSourceStream(ardHlsUrl, {});
      expect(ardHlsResolved).toMatchObject({
        videoUrl: "https://br-hls.ard-mcdn.de/synthetic/v1080.m3u8",
        audioUrl: "https://br-hls.ard-mcdn.de/synthetic/de.m3u8",
        language: "de",
        width: 1920,
        height: 1080,
      });

      // 2c. O2.3: ARD rotated query-token match and undeclared ctv-videos.daserste.de MP4 fallback
      //     both persist cleanly into SourceEnrichment and serve warm with 0 API / 0 Range calls.
      const ardTokenItem: ApiResultItem = {
        ...item,
        url_website: `https://www.ardmediathek.de/video/${ardTokenId}`,
        url_video_hd: ardTokenFilmlisteUrl,
        url_video: "",
        url_video_low: "",
      };
      const ardMp4FallbackItem: ApiResultItem = {
        ...item,
        channel: "ARD",
        url_website: `https://www.ardmediathek.de/video/${ardMp4FallbackId}`,
        url_video_hd: ardMp4FallbackUrl,
        url_video: "",
        url_video_low: "",
      };
      const o23Batch = await enrichSourceAudio([ardTokenItem, ardMp4FallbackItem]);
      expect(o23Batch.get(ardTokenItem)![0]).toMatchObject({
        audioLanguage: "de",
        sourceVideoDimensions: [{ url: ardTokenFilmlisteUrl, width: 1920, height: 1080 }],
        sourceAudioEvidence: {
          provider: "ard_media",
          videoId: ardTokenId,
          language: "de",
          mediaIdentity: mediaSourceIdentity(ardTokenFilmlisteUrl),
        },
      });
      expect(o23Batch.get(ardMp4FallbackItem)![0]).toMatchObject({
        audioLanguage: "de",
        sourceVideoDimensions: [{ url: ardMp4FallbackUrl, width: 1920, height: 1080 }],
      });
      expect(o23Batch.get(ardMp4FallbackItem)![0].sourceAudioEvidence).toBeUndefined();
      expect(mp4RangeCalls).toBe(1);

      const storedTokenRow = await readStoredArd(ardTokenFilmlisteUrl);
      expect(storedTokenRow).toMatchObject({
        sourceModule: "ard",
        audioLanguage: "de",
        width: 1920,
        height: 1080,
        status: "ok",
      });
      const storedFallbackRow = await readStoredArd(ardMp4FallbackUrl);
      expect(storedFallbackRow).toMatchObject({
        sourceModule: "ard",
        audioLanguage: "de",
        width: 1920,
        height: 1080,
        status: "ok",
      });
      expect(storedFallbackRow?.availableUntil?.toISOString()).toBe("2099-05-01T00:00:00.000Z");

      const callsAfterO23 = apiCalls;
      clearEnrichmentMemoryState();
      const warmTokenItem: ApiResultItem = {
        ...ardTokenItem,
        url_video_hd:
          "https://cdn-storage.br.de/synthetic/rotated-token-1080.mp4?edition=standard&token=filmliste-v3",
      };
      const warmFallbackItem: ApiResultItem = {
        ...ardMp4FallbackItem,
        url_video_hd:
          "https://ctv-videos.daserste.de/synthetic/undeclared-1080.mp4?token=filmliste-v3",
      };
      const warmO23 = await enrichSourceAudio([warmTokenItem, warmFallbackItem]);
      expect(apiCalls).toBe(callsAfterO23);
      expect(mp4RangeCalls).toBe(1);
      expect(warmO23.get(warmTokenItem)![0]).toMatchObject({
        audioLanguage: "de",
        sourceVideoDimensions: [{ url: warmTokenItem.url_video_hd, width: 1920, height: 1080 }],
      });
      expect(warmO23.get(warmFallbackItem)![0]).toMatchObject({
        audioLanguage: "de",
        sourceVideoDimensions: [{ url: warmFallbackItem.url_video_hd, width: 1920, height: 1080 }],
      });

      const apiCallsAfterArdHls = apiCalls;

      // 3. Read-only mode (PINGUFUNK_WRITES_ENABLED=0) reads warm rows cleanly without DB write errors
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
      const third = (await enrichSourceAudio([rotatedItem])).get(rotatedItem)!;
      expect(third[0].audioLanguage).toBe("de");
      expect(apiCalls).toBe(apiCallsAfterArdHls);

      // 4. Cycle 3 regression: availableUntil clamps expiresAt so expired rights are not served as valid
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
      const { saveStoredEnrichment, getStoredEnrichment, getStoredEnrichments, urlIdentityHash } =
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

      // 4b. Regression: poisoned status="ok" rows with no language/dimensions/expiry/edition flags
      //     (e.g. subtitle-only fallback after a failed probe) must neither be persisted nor served as hits.
      const emptyFallbackUrl = "https://nrodlzdf-a.akamaihd.net/synthetic/empty-fallback.mp4";
      await saveStoredEnrichment(emptyFallbackUrl, {
        sourceModule: "zdf",
        audioLanguage: null,
        subtitleLanguage: "de",
        subtitleLanguages: ["de"],
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        status: "ok",
      });
      expect(
        await prisma.sourceEnrichment.findUnique({
          where: { urlHash: urlIdentityHash(emptyFallbackUrl) },
        })
      ).toBeNull();

      const legacyPoisonedUrl = "https://nrodlzdf-a.akamaihd.net/synthetic/legacy-poisoned.mp4";
      await prisma.sourceEnrichment.create({
        data: {
          urlHash: urlIdentityHash(legacyPoisonedUrl),
          sourceModule: "zdf",
          audioLanguage: null,
          subtitleLanguagesJson: JSON.stringify(["de"]),
          originalVersion: false,
          audioDescription: false,
          signLanguage: false,
          clearSpeech: false,
          width: null,
          height: null,
          availableUntil: null,
          extraJson: null,
          status: "ok",
          enrichedAt: new Date(),
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        },
      });
      expect(await getStoredEnrichment(legacyPoisonedUrl)).toBeNull();
      expect((await getStoredEnrichments([legacyPoisonedUrl])).size).toBe(0);

      // 5. E1.2: ZDF & 3sat items enrich deterministically via zdfSource, persist availableUntil,
      //    subtitleLanguages, subtitleTracks, audioTracks, preserve multi-slot cache separation,
      //    and clamp expiresAt to availableUntil across SQLite and PostgreSQL 18.
      let zdfCalls = 0;
      const zdfStdUrl = "https://cdn-edge.zdf-fixture.invalid/zdf/26/std-1080.mp4?token=old1";
      const zdfAdUrl = "https://cdn-edge.zdf-fixture.invalid/zdf/26/ad-720.mp4?token=old2";
      const zdfSubUrl = "https://cdn-edge.zdf-fixture.invalid/zdf/26/deu-hoh.vtt";
      const threeSatUrl = "https://cdn-edge.zdf-fixture.invalid/3sat/26/kultur-1080.mp4";
      const soonExpiryIso = new Date(Date.now() + 90 * 60 * 1000).toISOString();

      vi.stubGlobal(
        "fetch",
        vi.fn<typeof globalThis.fetch>(async (input) => {
          const href = String(input);
          if (href.startsWith("https://www.zdf.de/")) {
            zdfCalls++;
            return new Response(
              `<script id="__NEXT_DATA__" type="application/json">{"props":{"ptmd":"https://api.zdf.de/tmd/2/ngplayer_2_5/vod/ptmd/mediathek/zdf-persist-1"}}</script>`,
              { status: 200 }
            );
          }
          if (href.startsWith("https://api.zdf.de/")) {
            zdfCalls++;
            return Response.json({
              documentId: "zdf-persist-1",
              status: { statusCode: "ok" },
              attributes: { endDate: soonExpiryIso },
              priorityList: [
                {
                  formitaeten: [
                    {
                      mimeType: "video/mp4",
                      qualities: [
                        {
                          width: 1920,
                          height: 1080,
                          bitrate: 3_600_000,
                          audio: {
                            tracks: [
                              { uri: zdfStdUrl, language: "deu", class: "main", label: "Deutsch" },
                            ],
                          },
                        },
                        {
                          width: 1280,
                          height: 720,
                          audio: {
                            tracks: [
                              {
                                uri: zdfAdUrl,
                                language: "deu",
                                class: "ad",
                                label: "Audiodeskription",
                              },
                            ],
                          },
                        },
                      ],
                    },
                  ],
                },
              ],
              captions: [
                {
                  uri: zdfSubUrl,
                  language: "deu",
                  format: "webvtt",
                  class: "hoh",
                },
              ],
            });
          }
          if (href.startsWith("https://www.3sat.de/")) {
            zdfCalls++;
            return new Response(
              `<script type="application/ld+json">{"@type":"VideoObject","name":"Kulturzeit","expires":"2099-03-01T00:00:00Z"}</script>
               <script id="__NEXT_DATA__" type="application/json">{"props":{"ptmd":"/tmd/2/ngplayer_2_5/vod/ptmd/3sat/3sat-1"}}</script>`,
              { status: 200 }
            );
          }
          if (href.startsWith("https://api.3sat.de/")) {
            zdfCalls++;
            return Response.json({
              documentId: "3sat-1",
              status: { statusCode: "ok" },
              attributes: { endDate: "2099-03-01T00:00:00Z" },
              priorityList: [
                {
                  formitaeten: [
                    {
                      mimeType: "video/mp4",
                      qualities: [
                        {
                          width: 1920,
                          height: 1080,
                          audio: { tracks: [{ uri: threeSatUrl, language: "deu", class: "main" }] },
                        },
                      ],
                    },
                  ],
                },
              ],
              captions: [],
            });
          }
          if (href.includes("arte-dispatch-master.m3u8")) {
            return new Response(
              `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="de",NAME="Deutsch",DEFAULT=YES,URI="https://cdn-edge.arte-fixture.invalid/de.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080,AUDIO="aud"
https://cdn-edge.arte-fixture.invalid/v1080.m3u8
`,
              { status: 200 }
            );
          }
          if (href.includes("zdf-dispatch-master.m3u8")) {
            return new Response(
              `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="deu",NAME="Deutsch",DEFAULT=YES,URI="https://cdn-edge.zdf-fixture.invalid/zdf/de.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="eng",NAME="Originalton",URI="https://cdn-edge.zdf-fixture.invalid/zdf/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=3200000,RESOLUTION=1920x1080,AUDIO="aud"
https://cdn-edge.zdf-fixture.invalid/zdf/v1080.m3u8
`,
              { status: 200 }
            );
          }
          return new Response("Not Found", { status: 404 });
        })
      );

      const zdfMultiItem: ApiResultItem = {
        channel: "ZDF",
        topic: "Krimi",
        title: "Fall 1",
        description: "",
        duration: 3600,
        size: 1200,
        filmlisteTimestamp: 1_750_000_000,
        url_website: "https://www.zdf.de/video/serien/krimi/fall-1-100",
        url_video_hd: zdfStdUrl,
        url_video: zdfAdUrl,
        url_video_low: "",
      };
      const threeSatItem: ApiResultItem = {
        channel: "3sat",
        topic: "Kulturzeit",
        title: "Kulturzeit Spezial",
        description: "",
        duration: 2400,
        size: 900,
        filmlisteTimestamp: 1_750_000_000,
        url_website: "https://www.3sat.de/kultur/kulturzeit/sendung-100.html",
        url_video_hd: threeSatUrl,
        url_video: "",
        url_video_low: "",
      };

      const zdfBatch = await enrichSourceAudio([zdfMultiItem, threeSatItem]);
      const zdfRows = zdfBatch.get(zdfMultiItem)!;
      expect(zdfRows).toHaveLength(2);
      expect(zdfRows[0]).toMatchObject({
        url_video_hd: zdfStdUrl,
        audioLanguage: "de",
        subtitleLanguages: ["de"],
        sourceSubtitleTracks: [
          { url: zdfSubUrl, language: "deu", format: "vtt", hearingImpaired: true },
        ],
      });
      expect(zdfRows[1]).toMatchObject({
        url_video: zdfAdUrl,
        audioLanguage: "de",
        audioDescription: true,
      });
      expect(zdfBatch.get(threeSatItem)![0]).toMatchObject({
        audioLanguage: "de",
        sourceVideoDimensions: [{ url: threeSatUrl, width: 1920, height: 1080 }],
      });

      const storedZdf = await getStoredEnrichment(zdfStdUrl);
      expect(storedZdf?.sourceModule).toBe("zdf");
      expect(storedZdf?.availableUntil?.toISOString()).toBe(soonExpiryIso);
      expect(storedZdf!.expiresAt.getTime()).toBeLessThanOrEqual(new Date(soonExpiryIso).getTime());

      // Warm DB cache hit with rotated query tokens preserves per-slot separation with 0 new API calls
      const callsBeforeWarm = zdfCalls;
      clearEnrichmentMemoryState();
      const rotatedZdf: ApiResultItem = {
        ...zdfMultiItem,
        url_video_hd: "https://cdn-edge.zdf-fixture.invalid/zdf/26/std-1080.mp4?token=new1",
        url_video: "https://cdn-edge.zdf-fixture.invalid/zdf/26/ad-720.mp4?token=new2",
      };
      const warmRows = (await enrichSourceAudio([rotatedZdf])).get(rotatedZdf)!;
      expect(zdfCalls).toBe(callsBeforeWarm);
      expect(warmRows).toHaveLength(2);
      expect(warmRows[0]).toMatchObject({
        audioLanguage: "de",
        subtitleLanguages: ["de"],
        sourceSubtitleTracks: [
          { url: zdfSubUrl, language: "deu", format: "vtt", hearingImpaired: true },
        ],
      });
      expect(warmRows[0].audioDescription).toBeUndefined();
      expect(warmRows[1].audioDescription).toBe(true);

      // 6. E1.2: Generic HLS stream resolution dispatches both ARTE and ZDF HLS manifests cleanly
      const arteResolved = await resolveSourceStream(
        "https://cdn-edge.arte-fixture.invalid/api/manifest/v1/Generate/de/123456-001-A.m3u8?case=arte-dispatch-master.m3u8",
        {}
      );
      expect(arteResolved).toMatchObject({
        videoUrl: "https://cdn-edge.arte-fixture.invalid/v1080.m3u8",
        audioUrl: "https://cdn-edge.arte-fixture.invalid/de.m3u8",
        language: "de",
      });
      const zdfResolved = await resolveSourceStream(
        "https://cdn-edge.zdf-fixture.invalid/zdf/zdf-dispatch-master.m3u8",
        {}
      );
      expect(zdfResolved).toMatchObject({
        videoUrl: "https://cdn-edge.zdf-fixture.invalid/zdf/v1080.m3u8",
        audioUrl: "https://cdn-edge.zdf-fixture.invalid/zdf/de.m3u8",
        language: "de",
        secondaryAudio: {
          url: "https://cdn-edge.zdf-fixture.invalid/zdf/en.m3u8",
          language: "eng",
          title: "Originalton",
        },
      });

      // 6b. F1.2: SRF public enrichment via il.srgssr.ch without OAuth + stable negative cache
      let srfIlCalls = 0;
      const srfActiveUrn = "urn:srf:video:aaaa1111-bbbb-cccc-dddd-eeeeeeeeeeee";
      const srfBlockedUrn = "urn:srf:video:bbbb2222-cccc-dddd-eeee-ffffffffffff";
      const srfHlsMaster = "https://cdn-srf.fixture.invalid/srf/active-master.m3u8";
      const srfSubVtt = "https://cdn-srf.fixture.invalid/srf/de.vtt";
      const srfBlockedUrl = "https://cdn-srf.fixture.invalid/srf/blocked-master.m3u8";

      vi.stubGlobal(
        "fetch",
        vi.fn<typeof globalThis.fetch>(async (input) => {
          const href = String(input);
          if (href.includes("aaaa1111-bbbb-cccc-dddd-eeeeeeeeeeee")) {
            srfIlCalls++;
            return Response.json({
              chapterUrn: srfActiveUrn,
              chapterList: [
                {
                  urn: srfActiveUrn,
                  validTo: "2099-07-01T00:00:00Z",
                  subtitleList: [
                    { locale: "de", language: "Deutsch", format: "VTT", url: srfSubVtt },
                  ],
                  resourceList: [{ url: srfHlsMaster, quality: "HD", protocol: "HLS" }],
                },
              ],
            });
          }
          if (href.includes("bbbb2222-cccc-dddd-eeee-ffffffffffff")) {
            srfIlCalls++;
            return Response.json({
              chapterUrn: srfBlockedUrn,
              chapterList: [
                {
                  urn: srfBlockedUrn,
                  validTo: "2020-01-01T00:00:00Z",
                  blockReason: "ENDDATE",
                  resourceList: [{ url: srfBlockedUrl, quality: "HD", protocol: "HLS" }],
                },
              ],
            });
          }
          if (href === srfHlsMaster) {
            return new Response(
              `#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="Deutsch",LANGUAGE="de",CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog",URI="https://cdn-srf.fixture.invalid/srf/sub.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=5500000,RESOLUTION=1920x1080,SUBTITLES="s"\nhttps://cdn-srf.fixture.invalid/srf/v1080.m3u8\n`,
              { status: 200 }
            );
          }
          return new Response("not found", { status: 404 });
        })
      );

      const srfActiveItem: ApiResultItem = {
        channel: "SRF",
        topic: "DOK",
        title: "SRF Persistenztest",
        description: "",
        duration: 2400,
        size: 0,
        filmlisteTimestamp: 1_700_000_000,
        url_website: `https://www.srf.ch/play/tv/dok/video/test?urn=${srfActiveUrn}`,
        url_video_hd: srfHlsMaster,
        url_video: "",
        url_video_low: "",
      };
      const srfBlockedItem: ApiResultItem = {
        ...srfActiveItem,
        title: "SRF Abgelaufen",
        url_website: `https://www.srf.ch/play/tv/dok/video/blocked?urn=${srfBlockedUrn}`,
        url_video_hd: srfBlockedUrl,
      };

      const srfEnriched = await enrichSourceAudio([srfActiveItem, srfBlockedItem]);
      expect(srfEnriched.get(srfActiveItem)![0]).toMatchObject({
        audioLanguage: "de",
        bandwidthBps: 5_500_000,
        sourceVideoDimensions: [{ url: srfHlsMaster, width: 1920, height: 1080 }],
        sourceSubtitleTracks: [
          { url: srfSubVtt, language: "deu", format: "vtt", hearingImpaired: true },
        ],
      });
      expect(srfEnriched.get(srfBlockedItem)).toEqual([]);

      // Negative cache for ENDDATE + past validTo must stay cached (>= 60s TTL) with 0 repeat calls
      const storedBlocked = await getStoredEnrichment(srfBlockedUrl);
      expect(storedBlocked).not.toBeNull();
      expect(storedBlocked!.status).toBe("unavailable");
      expect(storedBlocked!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 50_000);
      const callsBeforeRepeat = srfIlCalls;
      clearEnrichmentMemoryState();
      expect((await enrichSourceAudio([srfBlockedItem])).get(srfBlockedItem)).toEqual([]);
      expect(srfIlCalls).toBe(callsBeforeRepeat);

      // 6c. F1.3: ORF ON enrichment persists sourceModule="orf" (not downgraded to "generic") + HTTP 403 unavailable
      await prisma.config.upsert({
        where: { key: "provider.orf.enabled" },
        create: { key: "provider.orf.enabled", value: "true" },
        update: { value: "true" },
      });
      const { clearSettingsCache } = await import("../../src/lib/settings");
      clearSettingsCache();

      const orfSite = "https://on.orf.at/video/14289999/persist-orf";
      const orfHls = "https://cdn-orf.fixture.invalid/orf/persist-master.m3u8";
      const orfSub = "https://cdn-orf.fixture.invalid/orf/persist-de.ttml";
      const orfGeoHls = "https://cdn-orf.fixture.invalid/orf/geoblocked.m3u8";
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof globalThis.fetch>(async (input) => {
          const href = String(input);
          if (href === orfSite) {
            return new Response(
              `<html><head><script type="application/ld+json">${JSON.stringify({
                "@type": "VideoObject",
                expires: "2099-08-01T00:00:00Z",
              })}</script></head></html>`,
              { status: 200 }
            );
          }
          if (href === orfHls) {
            return new Response(
              `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4700000,RESOLUTION=1920x1080\nhttps://cdn-orf.fixture.invalid/orf/v1080.m3u8\n`,
              { status: 200 }
            );
          }
          if (href === orfGeoHls) {
            return new Response("Forbidden", { status: 403 });
          }
          return new Response("not found", { status: 404 });
        })
      );

      const orfItem: ApiResultItem = {
        channel: "ORF",
        topic: "Universum",
        title: "ORF Persistenztest",
        description: "",
        duration: 2700,
        size: 0,
        filmlisteTimestamp: 1_700_000_000,
        url_website: orfSite,
        url_video_hd: orfHls,
        url_video: "",
        url_video_low: "",
        url_subtitle: orfSub,
      };
      const orfGeoItem: ApiResultItem = {
        ...orfItem,
        title: "ORF Geoblock",
        url_website: "https://on.orf.at/video/14289998/geoblock",
        url_video_hd: orfGeoHls,
      };
      const orfBatch = await enrichSourceAudio([orfItem, orfGeoItem]);
      expect(orfBatch.get(orfItem)![0]).toMatchObject({
        audioLanguage: "de",
        bandwidthBps: 4_700_000,
        sourceVideoDimensions: [{ url: orfHls, width: 1920, height: 1080 }],
        sourceSubtitleTracks: [{ url: orfSub, language: "deu", format: "ttml" }],
      });
      expect(orfBatch.get(orfGeoItem)).toEqual([]);

      // Readback MUST keep sourceModule="orf" (never downgraded to "generic")
      const storedOrf = await getStoredEnrichment(orfHls);
      expect(storedOrf?.sourceModule).toBe("orf");
      expect(storedOrf?.availableUntil?.toISOString()).toBe("2099-08-01T00:00:00.000Z");
      const storedOrfGeo = await getStoredEnrichment(orfGeoHls);
      expect(storedOrfGeo?.sourceModule).toBe("orf");
      expect(storedOrfGeo?.status).toBe("unavailable");

      // 7. E1.2/F1.3/R5.3a: GET /api/providers reports all 9 source modules including kika & phoenix
      const { GET: getProviders } = await import("../../src/app/api/providers/route");
      const providersRes = await getProviders();
      expect(providersRes.status).toBe(200);
      const providersBody = (await providersRes.json()) as {
        providers: Array<{ id: string; status: { enabled: boolean; healthy: boolean } }>;
        sourceModules: Array<{ id: string; supportsStreaming: boolean }>;
      };
      expect(providersBody.sourceModules.map((m) => m.id)).toEqual([
        "ard",
        "zdf",
        "arte",
        "srf",
        "orf",
        "kika",
        "phoenix",
        "youtube",
        "generic",
      ]);
      expect(providersBody.sourceModules.find((m) => m.id === "ard")?.supportsStreaming).toBe(true);
      expect(providersBody.sourceModules.find((m) => m.id === "zdf")?.supportsStreaming).toBe(true);
      expect(providersBody.sourceModules.find((m) => m.id === "orf")?.supportsStreaming).toBe(true);
      expect(providersBody.providers.find((p) => p.id === "orf")?.status).toEqual({
        enabled: true,
        healthy: true,
      });

      // 7b. O2.3: Stored ARD HLS enrichment hydrates across rotated tokens via mediaSourceIdentity
      //     while rejecting unknown selectors like &audio=other fail-closed.
      {
        const { mediaSourceIdentity } = await import("../../src/sources/registry");
        const { getStoredEnrichments, saveStoredEnrichment, urlIdentityHash } =
          await import("../../src/sources/enrichment-store");
        const gatewayHlsUrl = "https://cdn-ard.fixture.invalid/hls/master.m3u8?token=old-sig-1";
        const rotatedHlsUrl = "https://cdn-ard.fixture.invalid/hls/master.m3u8?token=new-sig-2";
        const otherAudioHlsUrl =
          "https://cdn-ard.fixture.invalid/hls/master.m3u8?token=new-sig-2&audio=other";

        await saveStoredEnrichment(gatewayHlsUrl, {
          sourceModule: "ard",
          audioLanguage: "de",
          originalVersion: false,
          audioDescription: false,
          signLanguage: false,
          clearSpeech: false,
          width: 1920,
          height: 1080,
          status: "ok",
        });

        expect(mediaSourceIdentity(rotatedHlsUrl)).toBe(mediaSourceIdentity(gatewayHlsUrl));
        expect(mediaSourceIdentity(otherAudioHlsUrl)).not.toBe(mediaSourceIdentity(gatewayHlsUrl));
        const storedLookup = await getStoredEnrichments([rotatedHlsUrl, otherAudioHlsUrl]);
        expect(storedLookup.get(urlIdentityHash(rotatedHlsUrl))).toMatchObject({
          sourceModule: "ard",
          audioLanguage: "de",
          status: "ok",
        });
        expect(storedLookup.get(urlIdentityHash(otherAudioHlsUrl))).toBeUndefined();
      }

      // 8. O4.2: getEnrichmentHealthSummary() & clearStoredEnrichments() dual-backend contract
      const {
        clearStoredEnrichments,
        getEnrichmentHealthSummary,
        isInNegativeCooldown,
        markNegativeCooldown,
      } = await import("../../src/sources/enrichment-store");
      const { MaintenanceModeError } = await import("../../src/lib/write-gate");

      await prisma.sourceEnrichment.deleteMany();
      const now = new Date();
      const future = new Date(now.getTime() + 60 * 60 * 1000);
      const past = new Date(now.getTime() - 60 * 1000);

      await prisma.sourceEnrichment.createMany({
        data: [
          {
            urlHash: urlIdentityHash("https://cdn.example/o42/ard-complete.mp4"),
            sourceModule: "ard",
            audioLanguage: "de",
            width: 1920,
            height: 1080,
            status: "ok",
            enrichedAt: now,
            expiresAt: future,
          },
          {
            urlHash: urlIdentityHash("https://cdn.example/o42/ard-expired.mp4"),
            sourceModule: "ard",
            audioLanguage: "de",
            width: 1920,
            height: 1080,
            status: "ok",
            enrichedAt: past,
            expiresAt: past,
          },
          {
            urlHash: urlIdentityHash("https://cdn.example/o42/zdf-complete.mp4"),
            sourceModule: "zdf",
            audioLanguage: "de",
            width: 1920,
            height: 1080,
            status: "ok",
            enrichedAt: now,
            expiresAt: future,
          },
          {
            urlHash: urlIdentityHash("https://cdn.example/o42/zdf-missing-dims.mp4"),
            sourceModule: "zdf",
            audioLanguage: "de",
            width: null,
            height: null,
            status: "ok",
            enrichedAt: now,
            expiresAt: future,
          },
          {
            urlHash: urlIdentityHash("https://cdn.example/o42/zdf-poisoned-empty.mp4"),
            sourceModule: "zdf",
            audioLanguage: null,
            width: null,
            height: null,
            status: "ok",
            enrichedAt: now,
            expiresAt: future,
          },
          {
            urlHash: urlIdentityHash("https://cdn.example/o42/zdf-unavailable.mp4"),
            sourceModule: "zdf",
            audioLanguage: null,
            width: null,
            height: null,
            status: "unavailable",
            enrichedAt: now,
            expiresAt: future,
          },
          {
            urlHash: urlIdentityHash("https://cdn.example/o42/arte-zero-height.mp4"),
            sourceModule: "arte",
            audioLanguage: "fr",
            width: 1920,
            height: 0,
            status: "ok",
            enrichedAt: now,
            expiresAt: future,
          },
          {
            urlHash: urlIdentityHash("https://cdn.example/o42/arte-unavailable.mp4"),
            sourceModule: "arte",
            audioLanguage: null,
            width: null,
            height: null,
            status: "unavailable",
            enrichedAt: now,
            expiresAt: future,
          },
          {
            urlHash: urlIdentityHash("https://cdn.example/o42/srf-error-status.mp4"),
            sourceModule: "srf",
            audioLanguage: "   ",
            width: -10,
            height: 720,
            status: "error",
            enrichedAt: now,
            expiresAt: future,
          },
          {
            urlHash: urlIdentityHash("https://cdn.example/o42/srf-whitespace-lang.mp4"),
            sourceModule: "srf",
            audioLanguage: "   ",
            width: 1920,
            height: 1080,
            status: "ok",
            enrichedAt: now,
            expiresAt: future,
          },
          {
            urlHash: urlIdentityHash("https://cdn.example/o42/srf-und-sentinel.mp4"),
            sourceModule: "srf",
            audioLanguage: "und",
            width: 1920,
            height: 1080,
            status: "ok",
            enrichedAt: now,
            expiresAt: future,
          },
          {
            urlHash: urlIdentityHash("https://cdn.example/o42/legacy-unknown-module.mp4"),
            sourceModule: "legacy_unknown",
            audioLanguage: "de",
            width: 1280,
            height: 720,
            status: "ok",
            enrichedAt: now,
            expiresAt: future,
          },
        ],
      });

      const summary = await getEnrichmentHealthSummary(now);
      expect(summary.modules.map((m) => m.sourceModule)).toEqual([
        "ard",
        "zdf",
        "arte",
        "srf",
        "orf",
        "kika",
        "phoenix",
        "youtube",
        "generic",
      ]);
      expect(summary.modules.find((m) => m.sourceModule === "ard")).toEqual({
        sourceModule: "ard",
        total: 1,
        okComplete: 1,
        okIncomplete: 0,
        unavailable: 0,
      });
      expect(summary.modules.find((m) => m.sourceModule === "zdf")).toEqual({
        sourceModule: "zdf",
        total: 4,
        okComplete: 1,
        okIncomplete: 2,
        unavailable: 1,
      });
      expect(summary.modules.find((m) => m.sourceModule === "arte")).toEqual({
        sourceModule: "arte",
        total: 2,
        okComplete: 0,
        okIncomplete: 1,
        unavailable: 1,
      });
      expect(summary.modules.find((m) => m.sourceModule === "srf")).toEqual({
        sourceModule: "srf",
        total: 3,
        okComplete: 0,
        okIncomplete: 3,
        unavailable: 0,
      });
      expect(summary.modules.find((m) => m.sourceModule === "generic")).toEqual({
        sourceModule: "generic",
        total: 1,
        okComplete: 1,
        okIncomplete: 0,
        unavailable: 0,
      });
      expect(summary.totals).toEqual({
        total: 11,
        okComplete: 3,
        okIncomplete: 6,
        unavailable: 2,
      });
      // Sum invariant holds unconditionally across every module and totals
      for (const m of summary.modules) {
        expect(m.total).toBe(m.okComplete + m.okIncomplete + m.unavailable);
      }

      // Read-only guard must fail closed before touching DB or in-memory negative cooldowns
      markNegativeCooldown("o42-cooldown-key", 60_000);
      expect(isInNegativeCooldown("o42-cooldown-key")).toBe(true);
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
      await expect(clearStoredEnrichments("zdf")).rejects.toBeInstanceOf(MaintenanceModeError);
      await expect(clearStoredEnrichments()).rejects.toBeInstanceOf(MaintenanceModeError);
      expect(await prisma.sourceEnrichment.count()).toBe(12);
      expect(isInNegativeCooldown("o42-cooldown-key")).toBe(true);

      // Selective reset deletes ONLY ZDF rows and clears negative cooldowns; ARD & ARTE stay intact
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
      expect(await clearStoredEnrichments("zdf")).toEqual({ deletedCount: 4 });
      expect(isInNegativeCooldown("o42-cooldown-key")).toBe(false);

      // Clearing "generic" also clears legacy/unknown sourceModule rows folded into "generic"
      expect(await clearStoredEnrichments("generic")).toEqual({ deletedCount: 1 });
      expect(
        (await getEnrichmentHealthSummary(now)).modules.find((m) => m.sourceModule === "generic")
      ).toEqual({
        sourceModule: "generic",
        total: 0,
        okComplete: 0,
        okIncomplete: 0,
        unavailable: 0,
      });

      const afterZdfClear = await getEnrichmentHealthSummary(now);
      expect(afterZdfClear.modules.find((m) => m.sourceModule === "zdf")).toEqual({
        sourceModule: "zdf",
        total: 0,
        okComplete: 0,
        okIncomplete: 0,
        unavailable: 0,
      });
      expect(afterZdfClear.modules.find((m) => m.sourceModule === "ard")).toEqual({
        sourceModule: "ard",
        total: 1,
        okComplete: 1,
        okIncomplete: 0,
        unavailable: 0,
      });
      expect(afterZdfClear.modules.find((m) => m.sourceModule === "arte")).toEqual({
        sourceModule: "arte",
        total: 2,
        okComplete: 0,
        okIncomplete: 1,
        unavailable: 1,
      });

      // Full reset removes remaining active + expired rows (1 ard active + 1 ard expired + 2 arte + 3 srf)
      expect(await clearStoredEnrichments()).toEqual({ deletedCount: 7 });
      expect(await prisma.sourceEnrichment.count()).toBe(0);
      expect((await getEnrichmentHealthSummary(now)).totals).toEqual({
        total: 0,
        okComplete: 0,
        okIncomplete: 0,
        unavailable: 0,
      });

      // 9. S1.2: Stale ARD Filmliste URL -> live URL alias persistence, warm 0-HTTP-call hydration
      // with sourceAudioEvidence & slot deduplication, legacy generic self-healing, and anti-loop guard
      {
        const { HttpRequestBudget } = await import("../../src/lib/fetch-retry");
        const { enrichSourceAudio } = await import("../../src/sources/registry");
        const { isStoredEnrichmentSettled } = await import("../../src/sources/facts-hydration");
        const { generateMatchedMovieRssItems } = await import("../../src/protocol/newznab");
        const { decodeReleaseFromSearchParams } = await import("../../src/protocol/nzb-release");

        const s12Id = Buffer.from("crid://ard.de/planARD_s12-runtime-test_ganzeSendung").toString(
          "base64url"
        );
        const staleHd =
          "https://ctv-videos.daserste.de/de/2026/08/26/S12FILM/S12FILM_100_sendeton_1920x1080.mp4";
        const staleSd =
          "https://ctv-videos.daserste.de/de/2026/08/26/S12FILM/S12FILM_100_sendeton_1280x720.mp4";
        const staleLow =
          "https://ctv-videos.daserste.de/de/2026/08/26/S12FILM/S12FILM_100_sendeton_640x360.mp4";
        const liveHd =
          "https://ctv-videos.daserste.de/de/2026/11/25/S12FILM/S12FILM_200_sendeton_1920x1080.mp4";
        const liveSd =
          "https://ctv-videos.daserste.de/de/2026/11/25/S12FILM/S12FILM_200_sendeton_1280x720.mp4";

        const s12Item = {
          channel: "ARD",
          topic: "Synthetischer S12 Film",
          title: "Synthetischer S12 Film",
          description: "",
          timestamp: 1_798_000_000,
          duration: 5718,
          size: 0,
          url_video_hd: staleHd,
          url_video: staleSd,
          url_video_low: staleLow,
          url_website: `https://www.ardmediathek.de/video/${s12Id}`,
          url_subtitle: "",
          filmlisteTimestamp: 1_798_000_000,
        };

        // Pre-seed legacy poisoned generic/audioLanguage:null rows (simulates pre-S1.2 Homelab DB).
        for (const staleUrl of [staleHd, staleSd, staleLow]) {
          await saveStoredEnrichment(staleUrl, {
            sourceModule: "generic",
            audioLanguage: null,
            originalVersion: false,
            audioDescription: false,
            signLanguage: false,
            clearSpeech: false,
            width: 1920,
            height: 1080,
            status: "ok",
          });
        }
        const preSeedRow = await getStoredEnrichment(staleHd);
        expect(isStoredEnrichmentSettled(s12Item, preSeedRow ?? undefined, staleHd)).toBe(false);

        const s12Fetch = vi.fn<typeof globalThis.fetch>(async () =>
          Response.json({
            widgets: [
              {
                id: s12Id,
                type: "player_ondemand",
                blockedByLoginOnly: false,
                blockedByFsk: false,
                geoblocked: false,
                availableTo: "2099-02-07T22:59:00Z",
                mediaCollection: {
                  embedded: {
                    streams: [
                      {
                        kind: "main",
                        media: [
                          {
                            url: liveHd,
                            mimeType: "video/mp4",
                            maxHResolutionPx: 1920,
                            maxVResolutionPx: 1080,
                            audios: [{ languageCode: "deu", kind: "standard" }],
                          },
                          {
                            url: liveSd,
                            mimeType: "video/mp4",
                            maxHResolutionPx: 1280,
                            maxVResolutionPx: 720,
                            audios: [{ languageCode: "deu", kind: "standard" }],
                          },
                        ],
                      },
                    ],
                  },
                },
              },
            ],
          })
        );
        vi.stubGlobal("fetch", s12Fetch);

        // Cold self-heal: upgrades legacy generic row to ard/de and persists alias pointers for all 3 stale slots.
        const coldMap = await enrichSourceAudio([s12Item], new HttpRequestBudget());
        const coldExpanded = coldMap.get(s12Item)!;
        expect(s12Fetch).toHaveBeenCalledTimes(1);
        expect(coldExpanded).toHaveLength(2);
        expect(coldExpanded[0]).toMatchObject({
          url_video_hd: liveHd,
          audioLanguage: "de",
          sourceAudioEvidence: {
            provider: "ard_media",
            videoId: s12Id,
            language: "de",
            mediaIdentity: mediaSourceIdentity(liveHd),
          },
        });

        // Warm lookup with identical 3 stale slots: 0 HTTP calls, deduplicated to 2 live URLs (0 duplicate GUIDs).
        s12Fetch.mockClear();
        const warmMap = await enrichSourceAudio([s12Item], new HttpRequestBudget());
        const warmExpanded = warmMap.get(s12Item)!;
        expect(s12Fetch).not.toHaveBeenCalled();
        expect(warmExpanded).toHaveLength(2);
        expect(warmExpanded.map((r) => r.url_video_hd || r.url_video || r.url_video_low)).toEqual([
          liveHd,
          liveSd,
        ]);
        expect(warmExpanded[0].audioLanguage).toBe("de");
        expect(warmExpanded[0].sourceAudioEvidence).toEqual({
          provider: "ard_media",
          videoId: s12Id,
          language: "de",
          mediaIdentity: mediaSourceIdentity(liveHd),
        });

        // Emitted movie releases have unique GUIDs, explicit .GERMAN. tags, and freeze JobSpec.audioLanguage="de".
        const releases = warmExpanded.flatMap((variant) =>
          generateMatchedMovieRssItems(
            {
              item: variant,
              score: 100,
              titleMatch: "exact",
              durationDiff: 0,
              identityVerified: true,
            },
            {
              tmdbId: 1000866,
              imdbId: "tt30327451",
              title: "En fanfare",
              germanTitle: "Synthetischer S12 Film",
              aliases: [],
              productionYear: 2024,
              releaseDate: "2024-11-27",
              runtime: 102,
            },
            "all"
          )
        );
        expect(releases).toHaveLength(2);
        expect(new Set(releases.map((r) => r.guid.value)).size).toBe(2);
        expect(releases.every((r) => r.title.includes(".GERMAN."))).toBe(true);
        const { withReleaseSigningKey } = await import("../../src/lib/indexer-url");
        const { getReleaseSigningKey } = await import("../../src/lib/release-signing-key");
        const signingKey = await getReleaseSigningKey();
        const decodedMovie = decodeReleaseFromSearchParams(
          withReleaseSigningKey(
            signingKey,
            () => new URL(releases[0].enclosure.url, "http://fixture.invalid").searchParams
          ),
          signingKey
        );
        expect(decodedMovie.ok).toBe(true);
        if (decodedMovie.ok) {
          expect(decodedMovie.release.url).toBe(liveHd);
          expect(decodedMovie.release.mediaExpectations).toMatchObject({
            schema: "job_spec_v1",
            transport: "mp4",
            audioLanguage: "de",
          });
        }

        // 9c. Multi-slot read-only hydration (`/api/search` & `explainMatch` single owner):
        // preserves HD sourceAudioEvidence + availableUntil without SD clobbering AND hydrates
        // warm YouTube rows via url_website (including hiding `unavailable` YouTube rows).
        const { hydrateMultiSlotItemFromStore } =
          await import("../../src/sources/enrichment-renditions");
        const { createUiNzbDownloads } = await import("../../src/protocol/ui-nzb");
        const { parseNzbContent } = await import("../../src/protocol/nzb-release");
        const storedMap = await getStoredEnrichments([
          s12Item.url_video_hd,
          s12Item.url_video,
          s12Item.url_video_low,
        ]);
        const hydratedSearch = hydrateMultiSlotItemFromStore(s12Item, storedMap);
        expect(hydratedSearch.unavailable).toBe(false);
        expect(hydratedSearch.hydrated.url_video_hd).toBe(liveHd);
        expect(hydratedSearch.hydrated.url_video).toBe(liveSd);
        expect(hydratedSearch.hydrated.url_video_low).toBe("");
        // HD dimensions must stay at index 0 so `/api/search` reports 1080p instead of SD 720p.
        expect(hydratedSearch.hydrated.sourceVideoDimensions?.[0]).toEqual({
          url: liveHd,
          width: 1920,
          height: 1080,
        });
        expect(hydratedSearch.hydrated.sourceAudioEvidence).toEqual({
          provider: "ard_media",
          videoId: s12Id,
          language: "de",
          mediaIdentity: mediaSourceIdentity(liveHd),
        });
        // Lower-slot edition flags (e.g. AD on SD slot) must never leak onto the HD standard row.
        const sdAdRow = storedMap.get(urlIdentityHash(s12Item.url_video));
        const taintedMap = new Map(storedMap);
        if (sdAdRow) {
          taintedMap.set(urlIdentityHash(s12Item.url_video), {
            ...sdAdRow,
            audioDescription: true,
          });
        }
        const untaintedHd = hydrateMultiSlotItemFromStore(s12Item, taintedMap);
        expect(untaintedHd.hydrated.audioDescription).toBeUndefined();
        expect(untaintedHd.hydrated.sourceVideoDimensions?.[0]).toEqual({
          url: liveHd,
          width: 1920,
          height: 1080,
        });
        expect(hydratedSearch.stored?.availableUntil?.toISOString()).toBe(
          "2099-02-07T22:59:00.000Z"
        );
        const uiDownloads = createUiNzbDownloads(hydratedSearch.hydrated);
        const parsedUiReleases = Object.values(uiDownloads)
          .filter((body): body is string => Boolean(body))
          .map((body) => parseNzbContent(body));
        const hdRelease = parsedUiReleases.find((release) => release?.url === liveHd);
        expect(hdRelease).toBeTruthy();
        // `createUiNzbDownloads` strips `audioLanguage` whenever `sourceAudioEvidence.mediaIdentity`
        // does not match the HD rendition URL; `"de"` proves HD evidence was not clobbered by SD.
        expect(hdRelease?.mediaExpectations?.audioLanguage).toBe("de");

        // Warm YouTube item hydration via url_website + hiding `unavailable` YouTube items.
        const ytWebUrl = "https://www.youtube.com/watch?v=S12YtHydr01";
        const ytUnavailableUrl = "https://www.youtube.com/watch?v=S12YtGone02";
        const ytSelection = {
          videoFormat: "137",
          audioFormat: "140",
          audioTrack: "de",
          language: "de",
          width: 1920,
          height: 1080,
          duration: 2700,
        };
        const ytBaseRef = {
          version: 1 as const,
          family: "youtube" as const,
          videoId: "S12YtHydr01",
          channelId: "UC1234567890123456789012",
          playlistId: "PL1234567890123456",
          mappingRevision: "a".repeat(64),
          programme: { kind: "series" as const, targetId: 83172, season: 1, episode: 1 },
          originalTitle: "YouTube Warm Item",
        };
        await saveStoredEnrichment(ytWebUrl, {
          sourceModule: "youtube",
          audioLanguage: "de",
          originalVersion: false,
          audioDescription: false,
          signLanguage: false,
          clearSpeech: false,
          width: 1920,
          height: 1080,
          availableUntil: new Date("2027-03-01T00:00:00.000Z"),
          extraJson: JSON.stringify({
            sourceRef: { ...ytBaseRef, selection: ytSelection },
            duration: 2700,
          }),
          status: "ok",
        });
        await saveStoredEnrichment(ytUnavailableUrl, {
          sourceModule: "youtube",
          audioLanguage: null,
          originalVersion: false,
          audioDescription: false,
          signLanguage: false,
          clearSpeech: false,
          status: "unavailable",
        });
        const ytStoredMap = await getStoredEnrichments([ytWebUrl, ytUnavailableUrl]);
        const ytItem: ApiResultItem = {
          ...s12Item,
          channel: "YouTube",
          url_website: ytWebUrl,
          url_video_hd: "",
          url_video: "",
          url_video_low: "",
          sourceProviderId: "youtube",
          sourceRef: ytBaseRef,
        };
        const ytHydrated = hydrateMultiSlotItemFromStore(ytItem, ytStoredMap);
        expect(ytHydrated.unavailable).toBe(false);
        expect(ytHydrated.hydrated.audioLanguage).toBe("de");
        expect(ytHydrated.hydrated.sourceAudioEvidence?.provider).toBe("youtube");
        expect(ytHydrated.stored?.availableUntil?.toISOString()).toBe("2027-03-01T00:00:00.000Z");
        expect(
          hydrateMultiSlotItemFromStore({ ...ytItem, url_website: ytUnavailableUrl }, ytStoredMap)
            .unavailable
        ).toBe(true);

        // 9d. 3-slot ARD DGS item falling back to genericSource via enrichSourceAudio persists
        // `fallbackFrom: "ard"` and stays settled on warm multi-slot lookup (0 warm HTTP calls!).
        const dgsBytes = syntheticMp4(1280, 720, ["und"]);
        const dgsItem: ApiResultItem = {
          ...s12Item,
          title: "Synthetischer S12 Film (Gebärdensprache)",
          signLanguage: true,
          url_video_hd: "https://ctv-videos.daserste.de/de/2026/08/26/S12DGS/s12-dgs-hd.mp4",
          url_video: "https://ctv-videos.daserste.de/de/2026/08/26/S12DGS/s12-dgs-sd.mp4",
          url_video_low: "https://ctv-videos.daserste.de/de/2026/08/26/S12DGS/s12-dgs-low.mp4",
        };
        const dgsFetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
          if (String(input).startsWith("https://ctv-videos.daserste.de/de/2026/08/26/S12DGS/")) {
            return mp4RangeResponse(dgsBytes, init!);
          }
          return s12Fetch(input, init);
        });
        vi.stubGlobal("fetch", dgsFetch);
        const dgsCold = await enrichSourceAudio([dgsItem], new HttpRequestBudget());
        expect(dgsCold.get(dgsItem)?.[0]?.signLanguage).toBe(true);
        expect(dgsCold.get(dgsItem)?.[0]?.sourceVideoDimensions?.[0]).toMatchObject({
          width: 1280,
          height: 720,
        });
        expect((await getStoredEnrichment(dgsItem.url_video_hd))?.sourceModule).toBe("generic");
        expect(dgsFetch).toHaveBeenCalled();
        dgsFetch.mockClear();
        const dgsWarm = await enrichSourceAudio([dgsItem], new HttpRequestBudget());
        expect(dgsFetch).not.toHaveBeenCalled();
        expect(dgsWarm.get(dgsItem)?.[0]?.signLanguage).toBe(true);

        // 9e. Blocked / 404 ARD player via enrichSourceAudio persists `unavailable` across all
        // stale slots without generic fallback and resolves empty on warm lookup with 0 HTTP calls.
        const unavailId = Buffer.from("crid://hr.de/s12-unavail-404", "utf8").toString("base64url");
        const unavailItem: ApiResultItem = {
          ...s12Item,
          url_website: `https://www.ardmediathek.de/video/film/gone/${unavailId}`,
          url_video_hd: "https://hrardmediathek-a.akamaihd.net/video/2026/08/26/gone-hd.mp4",
          url_video: "https://hrardmediathek-a.akamaihd.net/video/2026/08/26/gone-sd.mp4",
          url_video_low: "https://hrardmediathek-a.akamaihd.net/video/2026/08/26/gone-low.mp4",
        };
        const unavailFetch = vi.fn<typeof globalThis.fetch>(
          async () => new Response("Not Found", { status: 404 })
        );
        vi.stubGlobal("fetch", unavailFetch);
        const unavailCold = await enrichSourceAudio([unavailItem], new HttpRequestBudget());
        expect(unavailCold.get(unavailItem)).toEqual([]);
        expect((await getStoredEnrichment(unavailItem.url_video_hd))?.status).toBe("unavailable");
        expect((await getStoredEnrichment(unavailItem.url_video))?.status).toBe("unavailable");
        unavailFetch.mockClear();
        const unavailWarm = await enrichSourceAudio([unavailItem], new HttpRequestBudget());
        expect(unavailWarm.get(unavailItem)).toEqual([]);
        expect(unavailFetch).not.toHaveBeenCalled();

        // 9f. Cold-vs-warm 720p-only live fallback keeps identical slot (`url_video`) and GUID.
        const sdOnlyId = Buffer.from("crid://hr.de/s12-sd-only", "utf8").toString("base64url");
        const live720 = "https://hrardmediathek-a.akamaihd.net/video/2026/11/25/s12-only-720.mp4";
        const sdOnlyItem: ApiResultItem = {
          ...s12Item,
          url_website: `https://www.ardmediathek.de/video/film/sdonly/${sdOnlyId}`,
          url_video_hd:
            "https://hrardmediathek-a.akamaihd.net/video/2026/08/26/sdonly-stale-hd.mp4",
          url_video: "https://hrardmediathek-a.akamaihd.net/video/2026/08/26/sdonly-stale-sd.mp4",
          url_video_low:
            "https://hrardmediathek-a.akamaihd.net/video/2026/08/26/sdonly-stale-low.mp4",
        };
        const sdOnlyFetch = vi.fn<typeof globalThis.fetch>(async () =>
          Response.json({
            widgets: [
              {
                id: sdOnlyId,
                type: "player_ondemand",
                availableTo: "2027-02-07T22:59:59.000Z",
                mediaCollection: {
                  embedded: {
                    streams: [
                      {
                        kind: "main",
                        media: [
                          {
                            url: live720,
                            mimeType: "video/mp4",
                            maxHResolutionPx: 1280,
                            maxVResolutionPx: 720,
                            audios: [{ kind: "standard", languageCode: "de" }],
                          },
                        ],
                      },
                    ],
                  },
                },
              },
            ],
          })
        );
        vi.stubGlobal("fetch", sdOnlyFetch);
        const sdCold = (await enrichSourceAudio([sdOnlyItem], new HttpRequestBudget())).get(
          sdOnlyItem
        )!;
        sdOnlyFetch.mockClear();
        const sdWarm = (await enrichSourceAudio([sdOnlyItem], new HttpRequestBudget())).get(
          sdOnlyItem
        )!;
        expect(sdOnlyFetch).not.toHaveBeenCalled();
        expect(sdCold).toHaveLength(1);
        expect(sdWarm).toHaveLength(1);
        expect(sdCold[0].url_video).toBe(live720);
        expect(sdCold[0].url_video_hd).toBe("");
        expect(sdWarm[0].url_video).toBe(live720);
        expect(sdWarm[0].url_video_hd).toBe("");

        // Restore S1.2 mock fetch for read-only maintenance mode verification.
        vi.stubGlobal("fetch", s12Fetch);
        await clearStoredEnrichments();
        vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
        s12Fetch.mockClear();
        const roMap = await enrichSourceAudio([s12Item], new HttpRequestBudget());
        expect(roMap.get(s12Item)?.[0]?.url_video_hd).toBe(liveHd);
        expect(await prisma.sourceEnrichment.count()).toBe(0);
        vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");

        // P1.2: Subtitle fetch fails closed on DNS rebinding (169.254.169.254) without invoking fetch.
        const { stageSubtitlesForDownload } = await import("../../src/server/subtitles");
        const rebindingFetchSpy = vi.fn(() => {
          throw new Error("subtitle fetch must never execute on private/link-local DNS result");
        });
        vi.stubGlobal("fetch", rebindingFetchSpy);
        const rebindingLookupSpy = vi.fn(async () => [{ address: "169.254.169.254", family: 4 }]);
        setHostLookupImplementationForTests(rebindingLookupSpy);
        const blockedSubtitles = await stageSubtitlesForDownload(
          "https://cdn-storage.br.de/synthetic/subtitle-rebinding-video.mp4",
          root,
          "subtitle-rebinding-test",
          undefined,
          "https://subtitles.example.invalid/rebinding-de.vtt"
        );
        expect(blockedSubtitles).toEqual([]);
        expect(rebindingLookupSpy).toHaveBeenCalledWith("subtitles.example.invalid");
        expect(rebindingFetchSpy).not.toHaveBeenCalled();

        // P2.3: SQL GROUP BY getEnrichmentHealthSummary parity across SQLite and PostgreSQL
        const { getEnrichmentHealthSummary } = await import("../../src/sources/enrichment-store");
        await prisma.sourceEnrichment.deleteMany();
        const healthNow = new Date();
        const healthFuture = new Date(healthNow.getTime() + 3_600_000);
        const healthExpired = new Date(healthNow.getTime() - 60_000);
        await prisma.sourceEnrichment.createMany({
          data: [
            {
              urlHash: "h-ard-ok-1",
              sourceModule: "ard",
              audioLanguage: " de ",
              width: 1920,
              height: 1080,
              status: "ok",
              expiresAt: healthFuture,
            },
            {
              urlHash: "h-ard-expired",
              sourceModule: "ard",
              audioLanguage: "de",
              width: 1920,
              height: 1080,
              status: "ok",
              expiresAt: healthExpired,
            },
            {
              urlHash: "h-zdf-und",
              sourceModule: "zdf",
              audioLanguage: "UND",
              width: 1920,
              height: 1080,
              status: "ok",
              expiresAt: healthFuture,
            },
            {
              urlHash: "h-zdf-multi",
              sourceModule: "zdf",
              audioLanguage: " multi\t",
              width: 1920,
              height: 1080,
              status: "ok",
              expiresAt: healthFuture,
            },
            {
              urlHash: "h-zdf-ws",
              sourceModule: "zdf",
              audioLanguage: "\t\r\n ",
              width: 1920,
              height: 1080,
              status: "ok",
              expiresAt: healthFuture,
            },
            {
              urlHash: "h-zdf-nodims",
              sourceModule: "zdf",
              audioLanguage: "de",
              width: null,
              height: 1080,
              status: "ok",
              expiresAt: healthFuture,
            },
            {
              urlHash: "h-zdf-unavail",
              sourceModule: "zdf",
              audioLanguage: null,
              width: null,
              height: null,
              status: "unavailable",
              expiresAt: healthFuture,
            },
            {
              urlHash: "h-legacy-mod",
              sourceModule: "legacy_unknown_broadcaster",
              audioLanguage: "de",
              width: 1280,
              height: 720,
              status: "ok",
              expiresAt: healthFuture,
            },
          ],
        });
        const health = await getEnrichmentHealthSummary(healthNow);
        const byMod = new Map(health.modules.map((m) => [m.sourceModule, m]));
        expect(byMod.get("ard")).toEqual({
          sourceModule: "ard",
          total: 1,
          okComplete: 1,
          okIncomplete: 0,
          unavailable: 0,
        });
        expect(byMod.get("zdf")).toEqual({
          sourceModule: "zdf",
          total: 5,
          okComplete: 0,
          okIncomplete: 4,
          unavailable: 1,
        });
        expect(byMod.get("generic")).toEqual({
          sourceModule: "generic",
          total: 1,
          okComplete: 1,
          okIncomplete: 0,
          unavailable: 0,
        });
        expect(health.totals).toEqual({
          total: 7,
          okComplete: 2,
          okIncomplete: 4,
          unavailable: 1,
        });

        // 13. R5.1a-2: FSK time-gated items persist `status: "fsk_time_gated"` with bounded evening cooldown
        //     (>= 60s, <= 14h+60s) and stay settled on warm DB lookup without repeat broadcaster fetches.
        setHostLookupImplementationForTests(async () => [{ address: "93.184.216.34", family: 4 }]);
        const fskId = Buffer.from("crid://ard.de/synthetic/r51a2-fsk-item").toString("base64url");
        const fskUrl = "https://cdn-storage.br.de/synthetic/r51a2-fsk-1080.mp4";
        let fskFetches = 0;
        vi.stubGlobal(
          "fetch",
          vi.fn<typeof globalThis.fetch>(async () => {
            fskFetches++;
            return Response.json({
              widgets: [
                {
                  id: fskId,
                  type: "player_ondemand",
                  blockedByLoginOnly: false,
                  blockedByFsk: true,
                  geoblocked: false,
                  availableTo: "2099-01-01T00:00:00Z",
                  mediaCollection: null,
                },
              ],
            });
          })
        );
        const fskItem: ApiResultItem = {
          ...item,
          url_website: `https://www.ardmediathek.de/video/${fskId}`,
          url_video_hd: fskUrl,
          url_video: "",
          url_video_low: "",
        };
        const fskFirst = (await enrichSourceAudio([fskItem])).get(fskItem);
        expect(fskFirst).toEqual([]);
        expect(fskFetches).toBe(1);

        const storedFsk = await getStoredEnrichment(fskUrl);
        expect(storedFsk).not.toBeNull();
        expect(storedFsk!.status).toBe("fsk_time_gated");
        const fskTtlMs = storedFsk!.expiresAt.getTime() - storedFsk!.enrichedAt.getTime();
        expect(fskTtlMs).toBeGreaterThanOrEqual(59_000);
        expect(fskTtlMs).toBeLessThanOrEqual(14 * 3600 * 1000 + 61_000);

        // Warm DB hit settles without repeating broadcaster fetch.
        clearEnrichmentMemoryState();
        const fskSecond = (await enrichSourceAudio([fskItem])).get(fskItem);
        expect(fskSecond).toEqual([]);
        expect(fskFetches).toBe(1);
      }
    } finally {
      setHostLookupImplementationForTests(null);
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
  }, 20_000);
}
