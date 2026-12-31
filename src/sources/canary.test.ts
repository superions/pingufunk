import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostLookupImplementationForTests } from "@/lib/ip-safety";
import type { ApiResultItem } from "@/types";
import {
  CANARY_BROADCASTERS,
  canaryExitCode,
  runSourceCanary,
  runYtdlpCanary,
  type CanaryBroadcaster,
  type CanaryReport,
} from "./canary";
import {
  DEFAULT_HTTP_ENRICHMENT_PROFILE,
  type SourceFacts,
  type SourceModule,
  type SourceModuleId,
} from "./types";

const ARD_ID = Buffer.from("crid://ard.de/synthetic/canary-item").toString("base64url");
const ARD_MP4 = "https://cdn-ard.example.invalid/canary/standard-1080.mp4";
const ARD_API = `https://api.ardmediathek.de/page-gateway/pages/ard/item/${ARD_ID}?embedded=true`;
const ZDF_PAGE = "https://www.zdf.de/video/serien/der-alte/canary-folge-100";
const ZDF_PTMD = "https://api.zdf.de/tmd/2/ngplayer_2_5/vod/ptmd/mediathek/canary100";
const ZDF_MP4 = "https://cdn-zdf.example.invalid/zdf/canary-1080.mp4";
const THREESAT_PAGE = "https://www.3sat.de/kultur/kulturzeit/canary-sendung-100.html";
const THREESAT_PTMD = "https://api.3sat.de/tmd/2/ngplayer_2_5/vod/ptmd/3sat/canary100";
const THREESAT_MP4 = "https://cdn-3sat.example.invalid/3sat/canary-720.mp4";
const ARTE_HLS =
  "https://manifest-arte.example.invalid/api/manifest/v1/Generate/de/123456-001-A.m3u8";
const ARTE_MP4 = "https://cdn.arte-provider.example/am/123456-001-A_SQ_0_VA-STA_1_MP4-2200.mp4";
const SRF_URN = "urn:srf:video:11111111-2222-3333-4444-555555555555";
const SRF_IL =
  "https://il.srgssr.ch/integrationlayer/2.0/srf/mediaComposition/video/11111111-2222-3333-4444-555555555555.json?onlyChapters=true";
const SRF_HLS = "https://cdn-srf.example.invalid/srf/master.m3u8";
const RTS_URN = "urn:rts:video:14281234";
const RTS_IL =
  "https://il.srgssr.ch/integrationlayer/2.0/rts/mediaComposition/video/14281234.json?onlyChapters=true";
const RTS_HLS = "https://cdn-rts.example.invalid/rts/master.m3u8";
const ORF_PAGE = "https://on.orf.at/video/14289999/canary-universum";
const ORF_HLS = "https://cdn-orf.example.invalid/orf/master.m3u8";
const KIKA_PAGE = "https://www.kika.de/sesamstrasse/videos/video123456";
const KIKA_API = "https://www.kika.de/_next-api/proxy/v1/videos/video123456";
const KIKA_MP4 = "https://pmdonlinekika-a.akamaihd.net/mp4dyn/canary-1080.mp4";
const PHOENIX_PAGE = "https://www.phoenix.de/sendungen/doku/canary-a-4829103.html";
const PHOENIX_API = "https://www.phoenix.de/response/id/4829103";
const PHOENIX_PTMD = "https://api.zdf.de/tmd/2/ngplayer_2_5/vod/ptmd/phoenix/canary_phx";
const PHOENIX_MP4 = "https://rodlzdf-a.akamaihd.net/none/phoenix/canary-1080.mp4";

const ARTE_MANIFEST = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="de",NAME="Deutsch",DEFAULT=YES,CHARACTERISTICS="tv.arte.audio.version.va-deu",URI="https://media-arte.example.invalid/de.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="de",NAME="Deutsch",URI="https://media-arte.example.invalid/sub-de.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud",SUBTITLES="subs"
https://media-arte.example.invalid/v1080.m3u8`;

beforeEach(() => {
  setHostLookupImplementationForTests(async () => [{ address: "93.184.216.34", family: 4 }]);
});
afterEach(() => {
  setHostLookupImplementationForTests(null);
});

const GENERIC_HLS = `#EXTM3U
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="de",NAME="Deutsch",URI="https://cdn.example.invalid/sub-de.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=5500000,RESOLUTION=1920x1080,SUBTITLES="subs"
https://cdn.example.invalid/v1080.m3u8`;

type MockResponse = { status?: number; headers?: Record<string, string>; body: unknown };

const makeItem = (channel: string, url_website: string, url_video_hd: string): ApiResultItem => ({
  channel,
  topic: "Canary",
  title: "Canary Sendung",
  description: "",
  filmlisteTimestamp: 1_750_000_000,
  duration: 2700,
  size: 0,
  url_website,
  url_video_hd,
  url_video: "",
  url_video_low: "",
});

const nextHtml = (ptmd: string): MockResponse => ({
  headers: { "content-type": "text/html" },
  body: `<script id="__NEXT_DATA__" type="application/json">{"props":{"ptmd":"${ptmd}"}}</script>`,
});

const ptmdJson = (id: string, end: string, uri: string, w: number, h: number): MockResponse => ({
  body: JSON.stringify({
    documentId: id,
    status: { statusCode: "ok" },
    attributes: { endDate: end },
    priorityList: [
      {
        formitaeten: [
          {
            type: "h264_aac_mp4_http_mp4_http",
            mimeType: "video/mp4",
            qualities: [
              {
                quality: "hd",
                width: w,
                height: h,
                audio: { tracks: [{ uri, language: "deu", class: "main" }] },
              },
            ],
          },
        ],
      },
    ],
  }),
});

const makeAllPassSamples = (): Record<CanaryBroadcaster, ApiResultItem> => ({
  ard: makeItem("ARD", `https://www.ardmediathek.de/video/${ARD_ID}`, ARD_MP4),
  zdf: makeItem("ZDF", ZDF_PAGE, ZDF_MP4),
  "3sat": makeItem("3Sat", THREESAT_PAGE, THREESAT_MP4),
  arte: makeItem("ARTE.DE", "https://www.arte.tv/de/videos/123456-001-A/canary/", ARTE_HLS),
  srf: makeItem("SRF", `https://www.srf.ch/play/tv/dok/video/canary?urn=${SRF_URN}`, SRF_HLS),
  rts: makeItem(
    "RTS",
    `https://www.rts.ch/play/tv/temps-present/video/canary?urn=${RTS_URN}`,
    RTS_HLS
  ),
  orf: makeItem("ORF", ORF_PAGE, ORF_HLS),
  kika: makeItem("KiKA", KIKA_PAGE, KIKA_MP4),
  phoenix: makeItem("PHOENIX", PHOENIX_PAGE, PHOENIX_MP4),
});

const ARD_PAGE_JSON = `{"widgets":[{"id":"${ARD_ID}","type":"player_ondemand","availableTo":"2099-01-01T00:00:00Z","mediaCollection":{"embedded":{"meta":{"ovLanguageCode":"deu"},"subtitles":[{"languageCode":"deu","sources":[{"kind":"webvtt","url":"https://cdn-ard.example.invalid/sub.vtt"}]}],"streams":[{"kind":"main","media":[{"url":"${ARD_MP4}","mimeType":"video/mp4","audios":[{"kind":"standard","languageCode":"deu"}],"maxHResolutionPx":1920,"maxVResolutionPx":1080}]}]}}}]}`;
const SRF_IL_JSON = `{"chapterUrn":"${SRF_URN}","chapterList":[{"urn":"${SRF_URN}","validTo":"2099-04-01T00:00:00Z","resourceList":[{"url":"${SRF_HLS}","quality":"HD","protocol":"HLS"}]}]}`;
const RTS_IL_JSON = `{"chapterUrn":"${RTS_URN}","chapterList":[{"urn":"${RTS_URN}","validTo":"2099-04-15T00:00:00Z","resourceList":[{"url":"${RTS_HLS}","quality":"HD","protocol":"HLS"}]}]}`;
const KIKA_API_JSON = `{"id":"video123456","expirationDate":"2099-06-01T00:00:00Z","webvttUrl":"https://www.kika.de/subtitles/canary.vtt","assets":[{"url":"${KIKA_MP4}","frameWidth":1920,"frameHeight":1080}]}`;
const PHOENIX_API_JSON = `{"id":"4829103","absatz":[{"basemedia":"canary_phx"}]}`;

const makeAllPassResponses = (): Record<string, MockResponse> => ({
  [ARD_API]: { body: ARD_PAGE_JSON },
  [ZDF_PAGE]: nextHtml(ZDF_PTMD),
  [ZDF_PTMD]: ptmdJson("canary100", "2099-02-01T00:00:00Z", ZDF_MP4, 1920, 1080),
  [THREESAT_PAGE]: nextHtml(THREESAT_PTMD),
  [THREESAT_PTMD]: ptmdJson("3sat100", "2099-03-01T00:00:00Z", THREESAT_MP4, 1280, 720),
  [ARTE_HLS]: { body: ARTE_MANIFEST },
  [SRF_IL]: { body: SRF_IL_JSON },
  [SRF_HLS]: { body: GENERIC_HLS },
  [RTS_IL]: { body: RTS_IL_JSON },
  [RTS_HLS]: { body: GENERIC_HLS },
  [ORF_PAGE]: {
    headers: { "content-type": "text/html" },
    body: `<html><head><script type="application/ld+json">{"@type":"VideoObject","expires":"2099-05-01T00:00:00Z"}</script></head></html>`,
  },
  [ORF_HLS]: { body: GENERIC_HLS },
  [KIKA_API]: { body: KIKA_API_JSON },
  [PHOENIX_API]: { body: PHOENIX_API_JSON },
  [PHOENIX_PTMD]: ptmdJson("canary_phx", "2099-07-01T00:00:00Z", PHOENIX_MP4, 1920, 1080),
});

const stubMod = (id: SourceModuleId, enrich: SourceModule["enrich"]): SourceModule => ({
  id,
  displayName: id.toUpperCase(),
  name: id,
  description: "",
  enrichmentProfile: DEFAULT_HTTP_ENRICHMENT_PROFILE,
  matches: () => true,
  enrich,
});

const okFacts = (
  sourceModule: SourceModuleId,
  audioLanguage: string | null,
  width: number | null,
  height: number | null
): SourceFacts => ({
  sourceModule,
  audioLanguage,
  originalVersion: false,
  audioDescription: false,
  signLanguage: false,
  clearSpeech: false,
  width,
  height,
  status: "ok",
});

function stubResponses(responses: Record<string, MockResponse>) {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const entry = responses[url];
      if (!entry) return new Response("Not found", { status: 404 });
      return new Response(
        typeof entry.body === "string" ? entry.body : JSON.stringify(entry.body),
        {
          status: entry.status ?? 200,
          headers: entry.headers,
        }
      );
    })
  );
}

const tempDirs: string[] = [];
function writeTempFixture(payload: unknown): string {
  const dir = mkdtempSync(path.join(tmpdir(), "pf-canary-test-"));
  tempDirs.push(dir);
  const filePath = path.join(dir, "fixture.json");
  writeFileSync(filePath, JSON.stringify(payload), "utf8");
  return filePath;
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Broadcaster contract canary evaluator (O4.4)", () => {
  it("evaluates all 9 real broadcasters (ard, zdf, 3sat, arte, srf, rts, orf, kika, phoenix) as pass via synthetic HTTP without DB access", async () => {
    stubResponses(makeAllPassResponses());

    const report = await runSourceCanary(makeAllPassSamples());
    expect(report.summary).toEqual({ total: 9, pass: 9, degraded: 0, fail: 0 });
    expect(report.results.map((r) => [r.broadcaster, r.sourceModule, r.status])).toEqual([
      ["ard", "ard", "pass"],
      ["zdf", "zdf", "pass"],
      ["3sat", "zdf", "pass"],
      ["arte", "arte", "pass"],
      ["srf", "srf", "pass"],
      ["rts", "srf", "pass"],
      ["orf", "orf", "pass"],
      ["kika", "kika", "pass"],
      ["phoenix", "phoenix", "pass"],
    ]);
    expect(report.results[0]).toMatchObject({
      audioLanguage: "de",
      width: 1920,
      height: 1080,
      availableUntil: "2099-01-01T00:00:00.000Z",
      subtitleCount: 1,
    });
    expect(report.results[5]).toMatchObject({
      broadcaster: "rts",
      sourceModule: "srf",
      audioLanguage: "fr",
      status: "pass",
    });
    expect(canaryExitCode(report, false)).toBe(0);
    expect(canaryExitCode(report, true)).toBe(0);
    expect(report.results.map((r) => r.broadcaster)).toEqual([...CANARY_BROADCASTERS]);
  });

  it("classifies degraded and fail states deterministically and enforces strict exit codes", async () => {
    stubResponses({
      [ORF_PAGE]: { body: "<html></html>" },
      [ORF_HLS]: { status: 403, body: "Forbidden" },
    });

    const samples = makeAllPassSamples();
    const arteDegraded = makeItem(
      "ARTE.DE",
      "https://www.arte.tv/de/videos/123456-001-A/canary/",
      ARTE_MP4
    );
    const report = await runSourceCanary(
      {
        ard: samples.ard,
        zdf: samples.zdf,
        arte: arteDegraded,
        srf: samples.srf,
        orf: samples.orf,
      },
      {
        modules: {
          zdf: stubMod("zdf", async () => okFacts("zdf", "und", 1280, 720)),
          srf: stubMod("srf", async () => okFacts("srf", "und", null, null)),
        },
      }
    );

    const byName = Object.fromEntries(report.results.map((r) => [r.broadcaster, r]));
    expect(byName.arte).toMatchObject({ status: "degraded", audioLanguage: "de", width: null });
    expect(byName.zdf).toMatchObject({ status: "degraded", audioLanguage: null, width: 1280 });
    expect(byName.ard.status).toBe("fail");
    expect(byName["3sat"]).toMatchObject({ status: "fail", note: "No sample provided" });
    expect(byName.srf.status).toBe("fail");
    expect(byName.orf).toMatchObject({ status: "fail" });
    expect(byName.orf.note).toMatch(/unavailable/i);
    expect(report.summary).toEqual({ total: 9, pass: 0, degraded: 2, fail: 7 });
    expect(canaryExitCode(report, false)).toBe(1);
    expect(canaryExitCode(report, true)).toBe(1);

    const degradedOnly = await runSourceCanary({ arte: arteDegraded }, { sources: ["arte"] });
    expect(degradedOnly.summary).toEqual({ total: 1, pass: 0, degraded: 1, fail: 0 });
    expect(canaryExitCode(degradedOnly, false)).toBe(0);
    expect(canaryExitCode(degradedOnly, true)).toBe(1);

    const empty: CanaryReport = {
      generatedAt: "",
      summary: { total: 0, pass: 0, degraded: 0, fail: 0 },
      results: [],
    };
    expect(canaryExitCode(empty, false)).toBe(1);
    expect(canaryExitCode(empty, true)).toBe(1);
  });

  it("isolates per-broadcaster timeouts and thrown errors without blocking healthy broadcasters", async () => {
    let sawAbort = false;
    const started = performance.now();
    const report = await runSourceCanary(makeAllPassSamples(), {
      sources: ["ard", "zdf", "arte"],
      timeoutMs: 60,
      modules: {
        ard: stubMod("ard", async (_item, ctx) => {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 1_500);
            ctx.signal?.addEventListener("abort", () => {
              sawAbort = true;
              clearTimeout(t);
            });
          });
          return null;
        }),
        zdf: stubMod("zdf", async () => {
          throw new Error("Simulated parser crash");
        }),
        arte: stubMod("arte", async () => okFacts("arte", "de", 1920, 1080)),
      },
    });

    expect(sawAbort).toBe(true);
    expect(performance.now() - started).toBeLessThan(400);
    const byName = Object.fromEntries(report.results.map((r) => [r.broadcaster, r]));
    expect(byName.ard.status).toBe("fail");
    expect(byName.ard.error).toMatch(/timed out/i);
    expect(byName.zdf.status).toBe("fail");
    expect(byName.zdf.error).toMatch(/Simulated parser crash/);
    expect(byName.arte).toMatchObject({
      status: "pass",
      audioLanguage: "de",
      width: 1920,
      height: 1080,
    });
  });

  it("never leaks tokens, headers, query secrets, or URLs in serialized reports", async () => {
    const envSecret = "canary-webhook-secret-98765";
    vi.stubEnv("PINGUFUNK_WEBHOOK_TOKEN", envSecret);
    const report = await runSourceCanary(
      {
        ard: makeItem(
          "ARD",
          "https://private.internal/watch?sig=deadbeef",
          "https://cdn.private.internal/video.mp4?hdnts=secret-edge-token"
        ),
        zdf: makeItem("ZDF", "https://www.zdf.de/video/s", "https://cdn.zdf.invalid/s.mp4"),
        arte: makeItem(
          "ARTE.DE",
          "https://www.arte.tv/de/videos/1/",
          "https://cdn.arte.invalid/s.mp4"
        ),
        srf: makeItem(
          "SRF",
          "https://www.srf.ch/play/tv/redirect/detail/1",
          "https://cdn.srf.invalid/s.m3u8"
        ),
      },
      {
        sources: ["ard", "zdf", "arte", "srf"],
        modules: {
          ard: stubMod("ard", async () => {
            throw new Error(
              `Failed https://user:secretpass@private.internal/stream.m3u8?token=tok123&apikey=key456 Authorization: Bearer jwt-secret-789 Cookie: sid=cookie999; session=SUPER_SECRET_COOKIE ${envSecret}`
            );
          }),
          zdf: stubMod("zdf", async () => {
            throw new Error(
              "Authorization: Basic dXNlcjpzZWNyZXRwYXNz Api-Auth: zdf_raw_secret_token_999"
            );
          }),
          arte: stubMod("arte", async () => {
            throw new Error(
              "Proxy socks5://user:pass@proxy.internal:1080 failed via //cdn.private.internal/stream.m3u8"
            );
          }),
          srf: stubMod("srf", async () => {
            throw new Error("Set-Cookie: a=1; b=SECOND_COOKIE_LEAK");
          }),
        },
      }
    );

    const json = JSON.stringify(report);
    for (const secret of [
      "https://",
      "http://",
      "socks5://",
      "proxy.internal",
      "cdn.private.internal",
      "secretpass",
      "private.internal",
      "tok123",
      "key456",
      "jwt-secret-789",
      "cookie999",
      "SUPER_SECRET_COOKIE",
      "SECOND_COOKIE_LEAK",
      "dXNlcjpzZWNyZXRwYXNz",
      "zdf_raw_secret_token_999",
      envSecret,
      "deadbeef",
      "secret-edge-token",
    ]) {
      expect(json).not.toContain(secret);
    }
    expect(report.results[0].error).toContain("[REDACTED");
  });

  it("isolates malformed fixture samples throwing in mod.matches() and rejects mul/multi/zxx language sentinels", async () => {
    const report = await runSourceCanary(
      {
        zdf: { channel: 123 } as unknown as ApiResultItem,
        ard: makeItem(
          "ARD",
          "https://www.ardmediathek.de/video/1",
          "https://cdn.ard.invalid/1.mp4"
        ),
        arte: makeItem(
          "ARTE.DE",
          "https://www.arte.tv/de/videos/1/",
          "https://cdn.arte.invalid/1.mp4"
        ),
        srf: makeItem(
          "SRF",
          "https://www.srf.ch/play/tv/redirect/detail/1",
          "https://cdn.srf.invalid/1.m3u8"
        ),
      },
      {
        sources: ["zdf", "ard", "arte", "srf"],
        modules: {
          ard: stubMod("ard", async () => okFacts("ard", "mul", 1920, 1080)),
          arte: stubMod("arte", async () => okFacts("arte", "multi", 1920, 1080)),
          srf: stubMod("srf", async () => okFacts("srf", "zxx", 1920, 1080)),
        },
      }
    );
    const byName = Object.fromEntries(report.results.map((r) => [r.broadcaster, r]));
    expect(byName.zdf.status).toBe("fail");
    expect(byName.zdf.error).toBeDefined();
    // Non-specific language sentinels downgrade to degraded (missing verified language), never pass.
    expect(byName.ard).toMatchObject({ status: "degraded", audioLanguage: null, width: 1920 });
    expect(byName.arte).toMatchObject({ status: "degraded", audioLanguage: null, width: 1920 });
    expect(byName.srf).toMatchObject({ status: "degraded", audioLanguage: null, width: 1920 });
  });

  it("enforces zero @/lib/mediathek-client imports anywhere under src/sources/**", () => {
    const sourcesRoot = path.resolve(import.meta.dirname);
    const files = walkTsFiles(sourcesRoot);
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      expect(readFileSync(file, "utf8"), path.relative(sourcesRoot, file)).not.toMatch(
        /mediathek-client/
      );
    }
  });

  it("executes scripts/tooling/canary-sources.mjs 100% offline against --fixture with deterministic exit codes", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const hookPath = path.resolve(repoRoot, "tests/fixtures/node-ts-alias-hook.mjs");
    const cliPath = path.resolve(repoRoot, "scripts/tooling/canary-sources.mjs");
    const runCli = (args: string[]) =>
      spawnSync(
        process.execPath,
        ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", hookPath, cliPath, ...args],
        {
          cwd: repoRoot,
          env: { ...process.env, PINGUFUNK_WRITES_ENABLED: "0" },
          encoding: "utf8",
          timeout: 15_000,
        }
      );

    const passFixture = writeTempFixture({
      samples: makeAllPassSamples(),
      responses: makeAllPassResponses(),
    });
    const passRun = runCli([
      "--source",
      "ard,arte",
      "--fixture",
      passFixture,
      "--strict",
      "--json",
    ]);
    expect(passRun.status, passRun.stderr).toBe(0);
    expect((JSON.parse(passRun.stdout) as CanaryReport).summary).toEqual({
      total: 2,
      pass: 2,
      degraded: 0,
      fail: 0,
    });

    const textRun = runCli(["--source", "ard", "--fixture", passFixture]);
    expect(textRun.status, textRun.stderr).toBe(0);
    expect(textRun.stdout).toContain("PASS");
    expect(textRun.stdout).not.toMatch(/https?:\/\//);

    const degradedFixture = writeTempFixture({
      arte: makeItem("ARTE.DE", "https://www.arte.tv/de/videos/123456-001-A/canary/", ARTE_MP4),
    });
    expect(runCli(["--source", "arte", "--fixture", degradedFixture, "--json"]).status).toBe(0);
    expect(
      runCli(["--source", "arte", "--fixture", degradedFixture, "--strict", "--json"]).status
    ).toBe(1);

    const failFixture = writeTempFixture({ ard: makeAllPassSamples().ard });
    const failRun = runCli(["--source", "ard", "--fixture", failFixture, "--json"]);
    expect(failRun.status).toBe(1);
    expect((JSON.parse(failRun.stdout) as CanaryReport).summary.fail).toBe(1);

    // Empty --fixture / --source must fail fast with usage exit code 2 (never fail open to live network).
    expect(runCli(["--fixture", ""]).status).toBe(2);
    expect(runCli(["--fixture", "   "]).status).toBe(2);
    expect(runCli(["--source", "", "--fixture", passFixture]).status).toBe(2);
    expect(runCli(["--source", ",", "--fixture", passFixture]).status).toBe(2);
  }, 20_000);

  it("evaluates yt-dlp binary & YouTube extractor canary offline (pass, missing binary, extractor failure, timeout)", async () => {
    const versionOnly = await runYtdlpCanary({
      probeVersion: async () => ({ success: true, version: "2026.03.17" }),
    });
    expect(versionOnly).toMatchObject({
      status: "pass",
      version: "2026.03.17",
      extractorChecked: false,
      extractorOk: null,
    });

    const withExtractor = await runYtdlpCanary({
      extractorUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      probeVersion: async () => ({ success: true, version: "2026.03.17" }),
      probeExtractor: async () => ({ success: true }),
    });
    expect(withExtractor).toMatchObject({
      status: "pass",
      version: "2026.03.17",
      extractorChecked: true,
      extractorOk: true,
    });

    const missingBinary = await runYtdlpCanary({
      probeVersion: async () => ({ success: false, error: "yt-dlp binary not found" }),
    });
    expect(missingBinary).toMatchObject({
      status: "fail",
      version: null,
      extractorChecked: false,
      extractorOk: null,
    });
    expect(missingBinary.error).toMatch(/not found/i);

    const extractorFailed = await runYtdlpCanary({
      extractorUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      probeVersion: async () => ({ success: true, version: "2026.03.17" }),
      probeExtractor: async () => ({
        success: false,
        error: "HTTP 429 on https://www.youtube.com/watch?v=secret&token=abc",
      }),
    });
    expect(extractorFailed).toMatchObject({
      status: "degraded",
      version: "2026.03.17",
      extractorChecked: true,
      extractorOk: false,
    });
    expect(extractorFailed.error).not.toContain("https://");
    expect(extractorFailed.error).not.toContain("token=abc");

    let sawAbort = false;
    const timedOut = await runYtdlpCanary({
      timeoutMs: 100,
      probeVersion: async ({ signal }) => {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1_500);
          signal?.addEventListener("abort", () => {
            sawAbort = true;
            clearTimeout(t);
          });
        });
        return { success: true, version: "never" };
      },
    });
    expect(sawAbort).toBe(true);
    expect(timedOut.status).toBe("fail");
    expect(timedOut.error).toMatch(/timed out/i);

    stubResponses(makeAllPassResponses());
    const reportWithFailYtdlp = await runSourceCanary(makeAllPassSamples(), {
      sources: ["ard"],
      ytdlp: { probeVersion: async () => ({ success: false, error: "missing" }) },
    });
    expect(reportWithFailYtdlp.ytdlp?.status).toBe("fail");
    expect(canaryExitCode(reportWithFailYtdlp, false)).toBe(1);

    const reportWithDegradedYtdlp = await runSourceCanary(makeAllPassSamples(), {
      sources: ["ard"],
      ytdlp: {
        extractorUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        probeVersion: async () => ({ success: true, version: "2026.03.17" }),
        probeExtractor: async () => ({ success: false, error: "extractor error" }),
      },
    });
    expect(reportWithDegradedYtdlp.ytdlp?.status).toBe("degraded");
    expect(canaryExitCode(reportWithDegradedYtdlp, false)).toBe(0);
    expect(canaryExitCode(reportWithDegradedYtdlp, true)).toBe(1);
  });
});
