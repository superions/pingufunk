const nativeFetch = globalThis.fetch;
import { readFileSync, writeFileSync, existsSync, appendFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";
import { Server } from "node:http";
await import("/qa/media-provider.mjs");
const sourceFetch = globalThis.fetch;
// The base provider validates the exact disposable DB and owner first.
// Only owned application aliases can receive integration API calls.
const ports = { sonarr: "8989", radarr: "7878", prowlarr: "9696", pingufunk: "6767" };
const scenario = existsSync("/qa/scenario.json")
  ? JSON.parse(readFileSync("/qa/scenario.json", "utf8"))
  : {};
const sourceAudio = process.env.PINGUFUNK_ARR_QA_SOURCE_AUDIO === "1";
const renditionQuality =
  scenario.renditionQuality ?? process.env.PINGUFUNK_ARR_QA_RENDITION_QUALITY;
const localizedEpisode =
  scenario.localizedEpisode ?? process.env.PINGUFUNK_ARR_QA_LOCALIZED_EPISODE === "1";
const runtimeConflict =
  scenario.runtimeConflict ?? process.env.PINGUFUNK_ARR_QA_RUNTIME_CONFLICT === "1";
const tvDelivery = process.env.PINGUFUNK_ARR_QA_TV_DELIVERY === "1";
const tvDeliveryEpisodesPerSeason = Math.max(
  1,
  Math.min(40, Number(process.env.PINGUFUNK_ARR_QA_EPISODES_PER_SEASON ?? "40") || 40)
);
const youtube = process.env.PINGUFUNK_ARR_QA_YOUTUBE === "1";
const programme = process.env.PINGUFUNK_ARR_QA_PROGRAMME === "1";
const programmeResponse = programme
  ? (await import("/qa/programme-provider.mjs")).programmeFixture("/qa")
  : undefined;
if (youtube || programme) {
  const emit = Server.prototype.emit;
  Server.prototype.emit = function (event, request, response, ...rest) {
    if (
      youtube &&
      event === "request" &&
      (request?.url?.startsWith("/api/newznab/fake_nzb_download?") ||
        request?.url?.startsWith("/api/newznab?"))
    ) {
      const url = new URL(request.url, "http://pingufunk:6767");
      const tokenParam =
        url.pathname === "/api/newznab" && url.searchParams.get("t") === "get"
          ? url.searchParams.get("id")
          : url.searchParams.get("token");
      if (tokenParam) {
        try {
          const decoded = JSON.parse(
            inflateRawSync(Buffer.from(tokenParam, "base64url"), {
              maxOutputLength: 8192,
            }).toString("utf8")
          );
          const expected = decoded?.s;
          if (expected?.schema === "job_spec_v1" && expected.programmeBinding?.kind === "series") {
            const title = String(decoded.t ?? "");
            if (!title.startsWith("Synthetic.Series."))
              throw Error("Owned canonical release required");
            decoded.t = title.replace(/^Synthetic\.Series\./, "Deutsche.Testserie.");
            const reencoded = deflateRawSync(Buffer.from(JSON.stringify(decoded), "utf8")).toString(
              "base64url"
            );
            url.searchParams.set(url.pathname === "/api/newznab" ? "id" : "token", reencoded);
            request.url = url.pathname + url.search;
            appendFileSync(
              "/qa/youtube-legacy-names.jsonl",
              JSON.stringify({ id: expected.youtubeRef?.videoId ?? expected.programmeBinding.id }) +
                "\n"
            );
          }
        } catch {
          // Ignore malformed non-matching tokens in test shim
        }
      } else if (url.pathname === "/api/newznab/fake_nzb_download") {
        const raw = url.searchParams.get("encodedExpectations");
        const expected = raw ? JSON.parse(Buffer.from(raw, "base64").toString("utf8")) : null;
        if (expected?.version === 5 && expected.sourceRef?.programme?.kind === "series") {
          const title = Buffer.from(url.searchParams.get("encodedTitle") ?? "", "base64").toString(
            "utf8"
          );
          if (!title.startsWith("Synthetic.Series."))
            throw Error("Owned canonical release required");
          // Emulate an NZB saved before the release-name correction. The frozen
          // binding and native download ID must survive its pre-transfer transition.
          url.searchParams.set(
            "encodedTitle",
            Buffer.from(title.replace(/^Synthetic\.Series\./, "Deutsche.Testserie.")).toString(
              "base64"
            )
          );
          request.url = url.pathname + url.search;
          appendFileSync(
            "/qa/youtube-legacy-names.jsonl",
            JSON.stringify({ id: expected.sourceRef.videoId }) + "\n"
          );
        }
      }
    }
    if (event === "request" && request?.url?.startsWith("/api/newznab")) {
      const query = new URL(request.url, "http://pingufunk:6767").searchParams;
      const fields = Object.fromEntries(
        ["t", "cat", "tmdbid", "imdbid", "tvdbid", "season", "ep", "q"].flatMap((key) => {
          const value = query.get(key);
          return value && (key !== "q" || /^Synthetic\b/.test(value))
            ? [[key, value.slice(0, 100)]]
            : [];
        })
      );
      response.once("finish", () =>
        appendFileSync(
          programme ? "/qa/programme-newznab.jsonl" : "/qa/youtube-newznab.jsonl",
          JSON.stringify({ ...fields, status: response.statusCode }) + "\n"
        )
      );
    }
    return emit.call(this, event, request, response, ...rest);
  };
}
const germanUrl = "https://fixture.akamaized.net/german.mp4";
const frenchUrl = "https://fixture.akamaized.net/french.mp4";
const ardId = Buffer.from("crid://example.invalid/synthetic/cdn-film").toString("base64url");
const ardUrl = "https://media.example.invalid/synthetic/film-1080.mp4?edition=standard";
let deliveryCache;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (programmeResponse) {
    const response = programmeResponse(url, init);
    if (response) return response;
  }
  if (
    youtube &&
    url.href === "https://raw.githubusercontent.com/superions/pingufunk/main/data/shows.json"
  )
    return Response.json([
      {
        tvdbId: 2147483002,
        name: "Synthetic Series",
        germanName: "Deutsche Testserie",
        aliases: [],
        episodes: Array.from({ length: 4 }, (_, i) => ({
          name: `Synthetic Episode ${Math.floor(i / 2) + 1}-${(i % 2) + 1}`,
          seasonNumber: Math.floor(i / 2) + 1,
          episodeNumber: (i % 2) + 1,
          aired: "2019-01-01",
          runtime: 1,
        })),
      },
    ]);
  if (
    youtube &&
    url.hostname === "rr1.synthetic.googlevideo.com" &&
    url.pathname === "/videoplayback"
  ) {
    const id = url.searchParams.get("id"),
      stream = url.searchParams.get("stream");
    if (!/^\d{11}$/.test(id ?? "") || !["video", "audio"].includes(stream))
      throw Error("Owned YouTube selector required");
    const format = url.searchParams.get("format");
    if (!(stream === "video" ? ["136", "137"].includes(format) : format === "140"))
      throw Error("Owned YouTube format required");
    const file = readFileSync(
      `/qa/youtube-${stream}${format === "136" ? "-720" : ""}.${stream === "video" ? "mp4" : "m4a"}`
    );
    const range = new Headers(init?.headers).get("Range");
    const part = range ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
    if (range && (!part || Number(part[2]) - Number(part[1]) >= 10 * 1024 * 1024))
      throw Error("Owned bounded YouTube range required");
    const start = part ? Number(part[1]) : 0;
    const end = part ? Math.min(Number(part[2]), file.length - 1) : file.length - 1;
    if (start > end) throw Error("Owned valid YouTube range required");
    appendFileSync(
      "/qa/youtube-transfers.jsonl",
      JSON.stringify({
        id,
        stream,
        format,
        sig: url.searchParams.get("sig"),
        start,
        end,
        total: file.length,
        ranged: !!part,
      }) + "\n"
    );
    return new Response(file.subarray(start, end + 1), {
      status: part ? 206 : 200,
      headers: {
        "Content-Type": stream === "video" ? "video/mp4" : "audio/mp4",
        "Content-Length": String(end - start + 1),
        ETag: `"${createHash("sha256").update(file).digest("hex")}"`,
        ...(part ? { "Content-Range": `bytes ${start}-${end}/${file.length}` } : {}),
      },
    });
  }
  if (tvDelivery && url.href === "https://rodlzdf-a.akamaihd.net/synthetic/delivery-expired.mp4") {
    const statsPath = "/qa/delivery-source-stats.json";
    const stats = existsSync(statsPath) ? JSON.parse(readFileSync(statsPath, "utf8")) : {};
    stats.expiredProbes = (stats.expiredProbes ?? 0) + 1;
    writeFileSync(statsPath, JSON.stringify(stats));
    return new Response(null, { status: 404 });
  }
  if (
    tvDelivery &&
    /^https:\/\/rodlzdf-a\.akamaihd\.net\/synthetic\/delivery-\d{2}-\d{2}\.mp4$/.test(url.href)
  ) {
    const stat = statSync("/qa/delivery.mp4");
    const cacheKey = `${stat.mtimeMs}:${stat.size}`;
    if (deliveryCache?.key !== cacheKey) {
      const data = readFileSync("/qa/delivery.mp4");
      deliveryCache = {
        key: cacheKey,
        data,
        etag: `"${createHash("sha256").update(data).digest("hex")}"`,
      };
    }
    const file = deliveryCache.data;
    const range = new Headers(init?.headers).get("Range");
    const statsPath = "/qa/delivery-source-stats.json";
    const stats = existsSync(statsPath)
      ? JSON.parse(readFileSync(statsPath, "utf8"))
      : { ranges: 0, transfers: 0 };
    stats[range ? "ranges" : "transfers"]++;
    writeFileSync(statsPath, JSON.stringify(stats));
    const headers = {
      "Content-Type": "video/mp4",
      ETag: deliveryCache.etag,
    };
    if (!range)
      return new Response(file, { headers: { ...headers, "Content-Length": String(file.length) } });
    await delay(10); // Bounded async range probe latency without starving full-series RSS enrichment.
    const part = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!part) throw new Error("Owned exact bounded range required");
    const start = Number(part[1]),
      end = Math.min(Number(part[2]), file.length - 1);
    if (end - start >= 1_048_576) throw new Error("Owned range window exceeded");
    return new Response(file.subarray(start, end + 1), {
      status: 206,
      headers: {
        ...headers,
        "Content-Range": `bytes ${start}-${end}/${file.length}`,
        "Content-Length": String(end - start + 1),
      },
    });
  }
  if (
    url.protocol === "http:" &&
    ports[url.hostname] === url.port &&
    url.pathname.startsWith("/api/")
  )
    return nativeFetch(input, { ...init, redirect: "error" });
  if (
    sourceAudio &&
    renditionQuality === "ard-1080p" &&
    url.href === `https://api.ardmediathek.de/page-gateway/pages/ard/item/${ardId}?embedded=true`
  )
    return Response.json({
      widgets: [
        {
          id: ardId,
          type: "player_ondemand",
          blockedByLoginOnly: false,
          blockedByFsk: false,
          geoblocked: false,
          availableTo: null,
          mediaCollection: {
            embedded: {
              meta: { ovLanguageCode: "deu" },
              streams: [
                {
                  kind: "main",
                  media: [
                    {
                      url: ardUrl,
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
  if (sourceAudio && url.href === "https://api.arte.tv/api/player/v2/config/de/123456-001-A") {
    if (renditionQuality === "arte-missing") return new Response(null, { status: 404 });
    const baseMeta = {
      providerId: "123456-001-A",
      title: "Synthetic Media",
      link: { url: "https://www.arte.tv/de/videos/123456-001-A/synthetic/" },
      duration: { seconds: 600 },
    };
    if (renditionQuality === "arte-empty") {
      return Response.json({ data: { attributes: { metadata: baseMeta, streams: [] } } });
    }
    return Response.json({
      data: {
        attributes: {
          metadata: baseMeta,
          streams: [
            {
              protocol: "HTTPS",
              url: germanUrl,
              versions: [{ eStat: { ml5: "VA" } }],
              ...(["720p", "conflicting"].includes(renditionQuality)
                ? { width: 1280, height: 720 }
                : {}),
            },
            {
              protocol: "HTTPS",
              url: frenchUrl,
              versions: [{ eStat: { ml5: "VOF-STA" } }],
            },
            ...(renditionQuality === "conflicting"
              ? [
                  {
                    protocol: "HTTPS",
                    url: germanUrl,
                    versions: [{ eStat: { ml5: "VA" } }],
                    width: 1920,
                    height: 1080,
                  },
                ]
              : []),
          ],
        },
      },
    });
  }
  if (url.hostname === "mediathekviewweb.de" && url.pathname === "/api/query") {
    if (youtube)
      return Response.json({
        result: {
          results: [],
          queryInfo: {
            totalResults: 0,
            resultCount: 0,
            filmlisteTimestamp: 1,
            searchEngineTime: 0,
          },
        },
        err: null,
      });
    const response = await sourceFetch(input, init);
    const data = await response.json();
    // The correlation variant deliberately has no source year: native metadata
    // correlation, not an already parseable fixture, must satisfy Radarr.
    const body = JSON.parse(init?.body ?? "{}");
    const terms = (body.queries ?? []).map((entry) => String(entry.query ?? "").toLowerCase());
    const normalized = (value) => value.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
    const matches = (row) =>
      terms.every((term) =>
        normalized(`${row.channel} ${row.topic} ${row.title}`).includes(normalized(term))
      );
    const rows = [];
    for (const row of data.result.results) {
      row.topic = "Synthetic Media";
      row.title =
        process.env.PINGUFUNK_ARR_QA_MOVIE_CORRELATION === "1"
          ? "Synthetic Media"
          : "Synthetic Media (2024)";
      row.duration = 600;
      if (sourceAudio) {
        row.channel = "ARTE.DE";
        row.url_website = "https://www.arte.tv/de/videos/123456-001-A/synthetic/";
        row.url_video = frenchUrl;
        row.url_video_hd = germanUrl;
        row.url_video_low = "";
        if (["720p", "ard-1080p"].includes(renditionQuality)) {
          // Mirror real ARD/ARTE HLS Filmliste rows where upstream reports size=0 so
          // Pingufunk's duration+bitrate size estimator is proven against unmodified Arr defaults.
          row.size = 0;
        }
        // One indexed rendition keeps native Unknown classification observable;
        // absence of a release would not prove the consumer's language/quality.
        if (["arte-missing", "arte-empty"].includes(renditionQuality)) row.url_video = "";
        if (renditionQuality === "ard-1080p") {
          row.channel = "RBB";
          row.url_website = `https://www.ardmediathek.de/video/${ardId}`;
          row.url_video = "";
          row.url_video_hd = ardUrl;
        }
      }
      if (matches(row)) rows.push(row);
      const episode = {
        ...row,
        topic: "Synthetic Series",
        title: localizedEpisode
          ? "Lokalisierter Quelltitel (S01E01)"
          : "Synthetic Series S01E01 - Synthetic Episode",
        ...(runtimeConflict ? { duration: 3540 } : {}),
      };
      if (matches(episode)) rows.push(episode);
    }
    if (tvDelivery && terms.some((term) => normalized(term).includes("syntheticseries"))) {
      rows.length = 0;
      for (let season = 1; season <= 2; season++)
        for (let episode = 1; episode <= tvDeliveryEpisodesPerSeason; episode++)
          rows.push({
            channel: "ZDF",
            topic: "Synthetic Series",
            title: `Synthetic Episode (S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")})`,
            description: "Owned cold-delivery fixture",
            filmlisteTimestamp: 1546387200,
            duration: 60,
            size: 0,
            url_website: `https://example.invalid/synthetic/delivery-${season}-${episode}`,
            url_video: "",
            url_video_low: "",
            url_video_hd: `https://rodlzdf-a.akamaihd.net/synthetic/delivery-${String(season).padStart(2, "0")}-${String(episode).padStart(2, "0")}.mp4`,
          });
      // An expired alternative must not poison an otherwise complete season
      // search or prevent the native consumer from requesting the next season.
      rows.unshift({
        ...rows[0],
        url_website: "https://example.invalid/000-expired",
        url_video_hd: "https://rodlzdf-a.akamaihd.net/synthetic/delivery-expired.mp4",
      });
      const offset = Number(body.offset ?? 0),
        size = Number(body.size ?? 1000);
      data.result.results = rows.slice(offset, offset + size);
      data.result.queryInfo = {
        totalResults: tvDeliveryEpisodesPerSeason * 2 + 1,
        resultCount: data.result.results.length,
        filmlisteTimestamp: 1546387200,
        searchEngineTime: 0,
      };
    } else if (tvDelivery && terms.length === 0) {
      // The primary feed really fills the complete bounded source window. An almost-empty fixture
      // would hide budget starvation between delivery, supplements and the catalogue.
      const offset = Number(body.offset ?? 0),
        size = Number(body.size ?? 1000);
      const statsPath = "/qa/delivery-source-stats.json";
      const stats = existsSync(statsPath)
        ? JSON.parse(readFileSync(statsPath, "utf8"))
        : { ranges: 0, transfers: 0 };
      stats.cataloguePages = (stats.cataloguePages ?? 0) + 1;
      writeFileSync(statsPath, JSON.stringify(stats));
      data.result.results = Array.from(
        { length: Math.max(0, Math.min(size, 5000 - offset)) },
        (_, i) => ({
          channel: "ZDF",
          topic: "Unrelated Programme",
          title: `Unrelated ${offset + i}`,
          description: "Owned primary RSS page",
          filmlisteTimestamp: 1546387200,
          duration: 60,
          size: 0,
          url_website: "https://example.invalid/unrelated",
          url_video: "https://example.invalid/unrelated.mp4",
          url_video_hd: "",
          url_video_low: "",
        })
      );
      data.result.queryInfo = {
        totalResults: 5000,
        resultCount: data.result.results.length,
        filmlisteTimestamp: 1546387200,
        searchEngineTime: 0,
      };
    } else data.result.results = rows;
    return Response.json(data);
  }
  return sourceFetch(input, init);
};
