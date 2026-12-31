#!/usr/bin/env node
/**
 * Manual broadcaster contract canary CLI.
 * Uses `tests/fixtures/node-ts-alias-hook.mjs` (preloaded via `--import` by `scripts/pf.mjs`)
 * and forces `PINGUFUNK_WRITES_ENABLED=0` so zero DB writes ever occur.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

process.env.PINGUFUNK_WRITES_ENABLED = "0";
// Idempotent when already preloaded via `--import`; supports direct `node` execution too.
await import("../../tests/fixtures/node-ts-alias-hook.mjs");

const canary = await import("../../src/sources/canary.ts");
const { setHostLookupImplementationForTests } = await import("../../src/lib/ip-safety.ts");
const { CANARY_BROADCASTERS, canaryExitCode, getCanarySourceModule, isCanaryBroadcaster } = canary;

const USAGE = `Usage: ./scripts/pf canary-sources [--source <list>] [--fixture <path>] [--ytdlp] [--ytdlp-url <url>] [--strict] [--json]\n  Broadcasters: ${CANARY_BROADCASTERS.join(", ")}\n`;
const CHANNELS = {
  ard: "ARD",
  zdf: "ZDF",
  "3sat": "3Sat",
  arte: "ARTE.DE",
  srf: "SRF",
  rts: "RTS",
  orf: "ORF",
  kika: "KiKA",
  phoenix: "PHOENIX",
};
const EDITION_RE =
  /\b(?:audiodeskription|gebärdensprache|gebaerdensprache|klare sprache|originalversion|ögs|oegs|dgs|ov|ad)\b/i;

function failUsage(message) {
  process.stderr.write(`canary-sources: ${message}\n${USAGE}`);
  process.exit(2);
}

function parseCliArgs(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        source: { type: "string", multiple: true },
        fixture: { type: "string" },
        ytdlp: { type: "boolean", default: false },
        "ytdlp-url": { type: "string" },
        strict: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    failUsage(err instanceof Error ? err.message : "invalid arguments");
  }
  if (values.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  const hasSourceFlag = (values.source?.length ?? 0) > 0;
  const tokens = (values.source ?? [])
    .flatMap((v) => v.split(","))
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (hasSourceFlag && tokens.length === 0) failUsage("source list must not be empty");
  for (const token of tokens)
    if (!isCanaryBroadcaster(token)) failUsage(`unknown broadcaster "${token}"`);
  let fixturePath = null;
  if (values.fixture !== undefined) {
    const trimmed = values.fixture.trim();
    if (!trimmed) failUsage("fixture path must not be empty");
    fixturePath = resolve(process.cwd(), trimmed);
  }
  const ytdlpUrl = values["ytdlp-url"]?.trim() || undefined;
  return {
    sources: tokens.length ? [...new Set(tokens)] : [...CANARY_BROADCASTERS],
    fixturePath,
    ytdlp: Boolean(values.ytdlp || ytdlpUrl),
    ytdlpUrl,
    strict: Boolean(values.strict),
    json: Boolean(values.json),
  };
}

function loadOfflineFixture(filePath) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    failUsage(`failed to read fixture JSON (${err instanceof Error ? err.message : "invalid"})`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    failUsage("fixture JSON must be an object");
  if (parsed.samples && typeof parsed.samples === "object" && !Array.isArray(parsed.samples)) {
    return {
      samples: parsed.samples,
      responses: parsed.responses && typeof parsed.responses === "object" ? parsed.responses : {},
    };
  }
  return { samples: parsed, responses: {} };
}

function installOfflineFetch(responses) {
  const prev = globalThis.fetch;
  const prevVitest = process.env.VITEST;
  process.env.VITEST = "true";
  setHostLookupImplementationForTests(async () => [{ address: "93.184.216.34", family: 4 }]);
  globalThis.fetch = async (input, init) => {
    if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : String(input.url);
    if (!Object.hasOwn(responses, url))
      return new Response("Offline fixture: unmocked URL", { status: 404 });
    const mock = responses[url];
    if (typeof mock?.error === "string") throw new Error(mock.error);
    const isJson = mock?.body !== undefined && typeof mock.body !== "string";
    const headers = mock?.headers ?? (isJson ? { "content-type": "application/json" } : undefined);
    const body =
      typeof mock?.body === "string" ? mock.body : isJson ? JSON.stringify(mock.body) : "";
    return new Response(body, {
      status: typeof mock?.status === "number" ? mock.status : 200,
      headers,
    });
  };
  return () => {
    globalThis.fetch = prev;
    setHostLookupImplementationForTests(null);
    if (prevVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = prevVitest;
  };
}

function hasHlsSlot(item) {
  return [item.url_video_hd, item.url_video, item.url_video_low].some(
    (u) => typeof u === "string" && /\.m3u8(?:[?#]|$)/i.test(u)
  );
}

function hostOk(b, item, validators) {
  const site = (item.url_website || "").toLowerCase();
  if (b === "zdf") return !/^3sat$/i.test(item.channel) && site.startsWith("https://www.zdf.de/");
  if (b === "3sat") return site.startsWith("https://www.3sat.de/");
  if (b === "arte")
    return /^arte\.de$/i.test(item.channel || "") && site.startsWith("https://www.arte.tv/");
  if (b === "srf" || b === "rts")
    return validators.srfUrnFromWebsite(item.url_website || "") !== null;
  if (b === "orf") return validators.isAllowedOrfWebsiteUrl(item.url_website || "");
  if (b === "kika") return site.startsWith("https://www.kika.de/");
  if (b === "phoenix") return site.startsWith("https://www.phoenix.de/");
  return true;
}

async function discoverLiveSamples(broadcasters) {
  const [
    { queryMediathekView },
    { HttpRequestBudget },
    { srfUrnFromWebsite },
    { isAllowedOrfWebsiteUrl },
  ] = await Promise.all([
    import("../../src/lib/mediathek-client.ts"),
    import("../../src/lib/fetch-retry.ts"),
    import("../../src/sources/srf/index.ts"),
    import("../../src/sources/orf/index.ts"),
  ]);
  const validators = { srfUrnFromWebsite, isAllowedOrfWebsiteUrl };
  const entries = await Promise.all(
    broadcasters.map(async (b) => {
      try {
        const items = await queryMediathekView([{ fields: ["channel"], query: CHANNELS[b] }], 100, {
          sortBy: "timestamp",
          sortOrder: "desc",
          future: false,
          requestBudget: new HttpRequestBudget(4, 10_000),
        });
        const mod = getCanarySourceModule(b);
        const ok = (items ?? []).filter(
          (i) =>
            i.duration >= 1800 &&
            Boolean(i.url_video_hd || i.url_video || i.url_video_low) &&
            hostOk(b, i, validators) &&
            mod.matches(i)
        );
        const preferred =
          b === "orf"
            ? (ok.find((i) => hasHlsSlot(i) && !EDITION_RE.test(i.title)) ??
              ok.find((i) => hasHlsSlot(i)))
            : undefined;
        return [b, preferred ?? ok.find((i) => !EDITION_RE.test(i.title)) ?? ok[0]];
      } catch {
        return [b, undefined];
      }
    })
  );
  return Object.fromEntries(entries.filter(([, item]) => item !== undefined));
}

function formatSummary(report) {
  const { total, pass, degraded, fail } = report.summary;
  const rows = report.results.map((r) => {
    const res = r.width && r.height ? `${r.width}x${r.height}` : "-";
    const detail = r.error ?? r.note ?? "";
    return `  ${r.broadcaster.padEnd(7)} ${r.status.toUpperCase().padEnd(8)} module=${r.sourceModule.padEnd(7)} lang=${(r.audioLanguage ?? "-").padEnd(4)} res=${res.padEnd(9)} subs=${r.subtitleCount} expiry=${r.availableUntil ?? "-"} ${r.durationMs}ms${detail ? `  ${detail}` : ""}`;
  });
  const lines = [
    `Broadcaster Contract Canary (${total} checked: ${pass} pass, ${degraded} degraded, ${fail} fail)`,
    ...rows,
  ];
  if (report.ytdlp) {
    const y = report.ytdlp;
    const detail = y.error ?? y.note ?? "";
    lines.push(
      `  ytdlp ${y.status.toUpperCase().padEnd(8)} version=${(y.version ?? "-").padEnd(12)} extractor=${y.extractorChecked ? (y.extractorOk ? "ok" : "fail") : "-"} ${y.durationMs}ms${detail ? `  ${detail}` : ""}`
    );
  }
  return lines.join("\n");
}

const opts = parseCliArgs(process.argv.slice(2));
let restoreFetch = null;
try {
  let samples;
  if (opts.fixturePath) {
    const loaded = loadOfflineFixture(opts.fixturePath);
    samples = loaded.samples;
    restoreFetch = installOfflineFetch(loaded.responses);
  } else samples = await discoverLiveSamples(opts.sources);
  const report = await canary.runSourceCanary(samples, {
    sources: opts.sources,
    ...(opts.ytdlp ? { ytdlp: opts.ytdlpUrl ? { extractorUrl: opts.ytdlpUrl } : true } : {}),
  });
  process.stdout.write(
    opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatSummary(report)}\n`
  );
  process.exit(canaryExitCode(report, opts.strict));
} finally {
  restoreFetch?.();
}
