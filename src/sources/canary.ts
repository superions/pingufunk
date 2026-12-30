import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import { describeError, redactText } from "@/lib/logger";
import { bindOwnedProcessAbort, buildSafeChildEnv } from "@/lib/owned-process";
import { productSettingsContext } from "@/lib/product-settings-context";
import { DEFAULT_PRODUCT_SETTINGS } from "@/lib/settings-schema";
import { getConfiguredYtdlpPath } from "@/lib/ytdlp-binary";
import type { ApiResultItem } from "@/types";
import { sourceModules } from "./modules";
import type { SourceFacts, SourceModule, SourceModuleId } from "./types";

export const CANARY_BROADCASTERS = ["ard", "zdf", "3sat", "arte", "srf", "orf"] as const;
export type CanaryBroadcaster = (typeof CANARY_BROADCASTERS)[number];
type CanaryStatus = "pass" | "degraded" | "fail";

export interface YtdlpCanaryResult {
  status: CanaryStatus;
  version: string | null;
  extractorChecked: boolean;
  extractorOk: boolean | null;
  durationMs: number;
  note?: string;
  error?: string;
}

export interface RunYtdlpCanaryOptions {
  /** Optional public HTTPS YouTube URL for a bounded `--dump-single-json --skip-download` extractor check. */
  extractorUrl?: string;
  /** Total bounded timeout in ms for yt-dlp checks; clamped to [100, 15_000] ms (default 8_000). */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Test injection seam for yt-dlp binary version check. */
  probeVersion?: (options: {
    timeoutMs: number;
    signal?: AbortSignal;
  }) => Promise<{ success: boolean; version?: string; error?: string }>;
  /** Test injection seam for yt-dlp YouTube extractor check. */
  probeExtractor?: (options: {
    url: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }) => Promise<{ success: boolean; error?: string }>;
}

interface CanarySourceResult {
  broadcaster: CanaryBroadcaster;
  sourceModule: SourceModuleId;
  status: CanaryStatus;
  audioLanguage: string | null;
  width: number | null;
  height: number | null;
  availableUntil: string | null;
  subtitleCount: number;
  durationMs: number;
  note?: string;
  error?: string;
}

export interface CanaryReport {
  generatedAt: string;
  summary: { total: number; pass: number; degraded: number; fail: number };
  results: CanarySourceResult[];
  ytdlp?: YtdlpCanaryResult;
}

export interface RunSourceCanaryOptions {
  sources?: readonly CanaryBroadcaster[];
  /** Per-broadcaster timeout in ms; clamped to HttpRequestBudget's [1, 15_000] ms ceiling. */
  timeoutMs?: number;
  /** Per-broadcaster HTTP attempt cap; clamped to HttpRequestBudget's [1, 32] ceiling. */
  maxAttempts?: number;
  signal?: AbortSignal;
  modules?: Partial<Record<CanaryBroadcaster, SourceModule>>;
  /** Optional bounded yt-dlp binary & YouTube extractor health check (never run in standard CI). */
  ytdlp?: boolean | RunYtdlpCanaryOptions;
}

const URL_RE =
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+|(?:^|(?<=[\s"'(<]))\/\/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:\/[^\s"'<>]*)?/gi;
const QUERY_RE = /[?&][A-Za-z0-9_.-]+=[^\s"'<>]+/g;
const AUTH_HEADER_RE =
  /\b((?:proxy-)?authorization|api-auth|x-api-key|x-auth-token|x-token)(\s*[:=]\s*)(?:(?:basic|bearer|token|digest)\s+)?[^\s,"';}]+/gi;
const COOKIE_RE = /\b((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/gi;
const UNVERIFIED_LANGS = new Set(["und", "unknown", "mul", "multi", "zxx"]);

const DEFAULT_MODULES: Readonly<Record<CanaryBroadcaster, SourceModule>> = Object.fromEntries(
  sourceModules.flatMap((mod) => (mod.canaryChannels ?? []).map((channel) => [channel, mod]))
) as Record<CanaryBroadcaster, SourceModule>;

// In-memory snapshot enables SRF/ORF public enrichment without DB reads or writes.
const CANARY_SETTINGS_SNAPSHOT = Object.freeze({
  values: Object.freeze({
    ...DEFAULT_PRODUCT_SETTINGS,
    "provider.srf.enabled": "true",
    "provider.orf.enabled": "true",
  }),
  isCurrent: () => true,
});

export const isCanaryBroadcaster = (value: string): value is CanaryBroadcaster =>
  (CANARY_BROADCASTERS as readonly string[]).includes(value);
export const getCanarySourceModule = (broadcaster: CanaryBroadcaster): SourceModule =>
  DEFAULT_MODULES[broadcaster];
const clampInt = (v: number | undefined, fallback: number, min: number, max: number): number =>
  typeof v === "number" && Number.isFinite(v)
    ? Math.max(min, Math.min(max, Math.trunc(v)))
    : fallback;
const posDim = (v: number | null | undefined): v is number =>
  typeof v === "number" && Number.isFinite(v) && v > 0;

function sanitizeCanaryError(error: unknown): string {
  const s = describeError(error);
  const rawMsg =
    error instanceof Error ? error.message : typeof error === "string" ? error : (s.message ?? "");
  const raw = [
    s.errorName,
    s.httpStatus !== undefined ? `HTTP ${s.httpStatus}` : "",
    s.code ?? "",
    rawMsg,
  ]
    .filter(Boolean)
    .join(": ")
    .replace(URL_RE, "[REDACTED_URL]")
    .replace(AUTH_HEADER_RE, "$1$2[REDACTED]")
    .replace(COOKIE_RE, "$1[REDACTED]");
  const cleaned = redactText(raw).replace(QUERY_RE, "[REDACTED_QUERY]").replace(/\s+/g, " ").trim();
  return cleaned.slice(0, 160) || "Error";
}

function makeFail(
  broadcaster: CanaryBroadcaster,
  sourceModule: SourceModuleId,
  durationMs: number,
  detail: { note?: string; error?: string }
): CanarySourceResult {
  return {
    broadcaster,
    sourceModule,
    status: "fail",
    audioLanguage: null,
    width: null,
    height: null,
    availableUntil: null,
    subtitleCount: 0,
    durationMs,
    ...detail,
  };
}

function classifyFacts(
  broadcaster: CanaryBroadcaster,
  sourceModule: SourceModuleId,
  facts: SourceFacts | null,
  durationMs: number
): CanarySourceResult {
  if (!facts)
    return makeFail(broadcaster, sourceModule, durationMs, { note: "Source returned no facts" });
  const lang =
    typeof facts.audioLanguage === "string" ? facts.audioLanguage.trim().toLowerCase() : "";
  const audioLanguage = lang && !UNVERIFIED_LANGS.has(lang) ? lang : null;
  const dim =
    posDim(facts.width) && posDim(facts.height)
      ? { width: facts.width, height: facts.height }
      : (facts.videoDimensions?.find((d) => posDim(d.width) && posDim(d.height)) ?? null);
  const endsAt =
    facts.sourceAvailability?.state === "declared_rights" ? facts.sourceAvailability.endsAt : null;
  const availableUntil =
    facts.availableUntil instanceof Date && Number.isFinite(facts.availableUntil.getTime())
      ? facts.availableUntil.toISOString()
      : typeof endsAt === "number" && Number.isFinite(endsAt)
        ? new Date(endsAt * 1000).toISOString()
        : null;
  const base = {
    broadcaster,
    sourceModule: facts.sourceModule ?? sourceModule,
    audioLanguage,
    width: dim?.width ?? null,
    height: dim?.height ?? null,
    availableUntil,
    subtitleCount: Math.max(
      facts.subtitleTracks?.length ?? 0,
      facts.subtitleLanguages?.length ?? 0,
      facts.subtitleLanguage ? 1 : 0
    ),
    durationMs,
  };
  if (facts.status === "error")
    return { ...base, status: "fail", note: "Source reported error status" };
  if (facts.status === "fsk_time_gated")
    return {
      ...base,
      status: "degraded",
      note: "Sample currently gated by FSK time window (20/22–06 CET/CEST)",
    };
  if (facts.status === "unavailable")
    return { ...base, status: "fail", note: "Sample unavailable (expired, geoblocked, or DRM)" };
  if (audioLanguage && base.width && base.height) return { ...base, status: "pass" };
  if (audioLanguage)
    return { ...base, status: "degraded", note: "Missing verified video dimensions" };
  if (base.width && base.height)
    return { ...base, status: "degraded", note: "Missing verified audio language" };
  return { ...base, status: "fail", note: "No verified audio language or video dimensions" };
}

async function evaluateBroadcaster(
  broadcaster: CanaryBroadcaster,
  sample: ApiResultItem | undefined,
  mod: SourceModule,
  cfg: { timeoutMs: number; maxAttempts: number; signal?: AbortSignal }
): Promise<CanarySourceResult> {
  const started = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - started));
  const fail = (detail: { note?: string; error?: string }) =>
    makeFail(broadcaster, mod.id, elapsed(), detail);
  if (!sample || typeof sample !== "object") return fail({ note: "No sample provided" });
  if (cfg.signal?.aborted) return fail({ error: "Canary aborted" });

  const controller = new AbortController();
  const onParentAbort = () => controller.abort(cfg.signal?.reason);
  cfg.signal?.addEventListener("abort", onParentAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!mod.matches(sample)) return fail({ note: "Sample does not match source module" });
    const budget = new HttpRequestBudget(cfg.maxAttempts, cfg.timeoutMs);
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(new Error(`Timeout after ${cfg.timeoutMs}ms`));
        reject(new Error(`Broadcaster canary timed out after ${cfg.timeoutMs}ms`));
      }, cfg.timeoutMs);
    });
    const run = productSettingsContext.run(CANARY_SETTINGS_SNAPSHOT, () =>
      mod.enrich(sample, { budget, signal: controller.signal, timeoutMs: cfg.timeoutMs })
    );
    // Prevent unhandledRejection if an uncooperative source rejects after timeout wins the race.
    void run.catch(() => {});
    return classifyFacts(broadcaster, mod.id, await Promise.race([run, timeout]), elapsed());
  } catch (error) {
    return fail({ error: sanitizeCanaryError(error) });
  } finally {
    if (timer) clearTimeout(timer);
    cfg.signal?.removeEventListener("abort", onParentAbort);
  }
}

const MAX_YTDLP_VERSION_STDOUT = 1024;
const MAX_YTDLP_EXTRACTOR_STDOUT = 64 * 1024;

function isSafeCanaryExtractorUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      !isPrivateOrLoopbackHostname(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function runBoundedYtdlpCommand(
  binaryPath: string,
  args: string[],
  timeoutMs: number,
  maxStdoutBytes: number,
  parentSignal?: AbortSignal
): Promise<{ ok: boolean; stdout: string; error?: string }> {
  if (parentSignal?.aborted) {
    return Promise.resolve({ ok: false, stdout: "", error: "Canary aborted" });
  }
  return new Promise((resolve) => {
    let settled = false;
    const controller = new AbortController();
    const onParentAbort = () => controller.abort(parentSignal?.reason);
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });

    const proc = spawn(/*turbopackIgnore: true*/ binaryPath, args, {
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildSafeChildEnv(),
    });
    bindOwnedProcessAbort(proc, controller.signal);

    const finish = (result: { ok: boolean; stdout: string; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
      resolve(result);
    };

    const timer = setTimeout(() => {
      controller.abort(new Error(`yt-dlp timed out after ${timeoutMs}ms`));
      finish({ ok: false, stdout: "", error: `yt-dlp timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();

    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < maxStdoutBytes) {
        stdout += chunk.toString().slice(0, maxStdoutBytes - stdout.length);
      }
    });
    proc.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < 2048) {
        stderr += chunk.toString().slice(0, 2048 - stderr.length);
      }
    });

    proc.on("close", (code) => {
      if (code === 0) finish({ ok: true, stdout });
      else finish({ ok: false, stdout, error: stderr.trim() || `yt-dlp exited with code ${code}` });
    });
    proc.on("error", (error) => {
      finish({
        ok: false,
        stdout: "",
        error: error instanceof Error ? error.message : "yt-dlp process failed",
      });
    });
  });
}

async function defaultProbeYtdlpVersion(options: {
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ success: boolean; version?: string; error?: string }> {
  const binaryPath = await getConfiguredYtdlpPath();
  try {
    await fs.access(binaryPath);
  } catch {
    return { success: false, error: "yt-dlp binary not found" };
  }
  const result = await runBoundedYtdlpCommand(
    binaryPath,
    ["--version"],
    options.timeoutMs,
    MAX_YTDLP_VERSION_STDOUT,
    options.signal
  );
  if (!result.ok || !result.stdout.trim()) {
    return { success: false, error: result.error || "yt-dlp returned empty version" };
  }
  return { success: true, version: result.stdout.trim().split(/\r?\n/)[0] };
}

async function defaultProbeYtdlpExtractor(options: {
  url: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ success: boolean; error?: string }> {
  if (!isSafeCanaryExtractorUrl(options.url)) {
    return { success: false, error: "Unsafe extractor URL" };
  }
  const binaryPath = await getConfiguredYtdlpPath();
  const socketTimeoutSec = Math.max(1, Math.min(10, Math.ceil(options.timeoutMs / 1000)));
  const result = await runBoundedYtdlpCommand(
    binaryPath,
    [
      "--dump-single-json",
      "--skip-download",
      "--no-warnings",
      "--socket-timeout",
      String(socketTimeoutSec),
      "--",
      options.url,
    ],
    options.timeoutMs,
    MAX_YTDLP_EXTRACTOR_STDOUT,
    options.signal
  );
  if (!result.ok) {
    return { success: false, error: result.error || "yt-dlp extractor failed" };
  }
  try {
    const parsed = JSON.parse(result.stdout) as { id?: unknown; title?: unknown };
    if (typeof parsed?.id === "string" || typeof parsed?.title === "string") {
      return { success: true };
    }
    return { success: false, error: "yt-dlp extractor returned incomplete metadata" };
  } catch {
    return { success: false, error: "yt-dlp extractor returned invalid JSON" };
  }
}

/**
 * Run a bounded read-only health check for the configured `yt-dlp` binary (`--version`)
 * and optional YouTube extractor metadata probe. Never auto-installs or writes files.
 */
export async function runYtdlpCanary(
  options: RunYtdlpCanaryOptions = {}
): Promise<YtdlpCanaryResult> {
  const started = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - started));
  const totalBudgetMs = clampInt(options.timeoutMs, 8_000, 100, 15_000);
  if (options.signal?.aborted) {
    return {
      status: "fail",
      version: null,
      extractorChecked: false,
      extractorOk: null,
      durationMs: elapsed(),
      error: "Canary aborted",
    };
  }

  const probeVersion = options.probeVersion ?? defaultProbeYtdlpVersion;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadlineAt = Date.now() + totalBudgetMs;
    const raceWithBudget = async <T>(work: Promise<T>): Promise<T> => {
      const remainingMs = Math.max(1, deadlineAt - Date.now());
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort(new Error(`yt-dlp canary timed out after ${totalBudgetMs}ms`));
          reject(new Error(`yt-dlp canary timed out after ${totalBudgetMs}ms`));
        }, remainingMs);
      });
      void work.catch(() => {});
      try {
        return await Promise.race([work, timeout]);
      } finally {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
      }
    };

    const versionRes = await raceWithBudget(
      probeVersion({ timeoutMs: totalBudgetMs, signal: controller.signal })
    );
    if (!versionRes.success || !versionRes.version?.trim()) {
      return {
        status: "fail",
        version: null,
        extractorChecked: false,
        extractorOk: null,
        durationMs: elapsed(),
        note: "yt-dlp binary unavailable",
        error: sanitizeCanaryError(versionRes.error ?? "yt-dlp unavailable"),
      };
    }

    const version = versionRes.version.trim();
    const extractorUrl = options.extractorUrl?.trim();
    if (!extractorUrl) {
      return {
        status: "pass",
        version,
        extractorChecked: false,
        extractorOk: null,
        durationMs: elapsed(),
      };
    }

    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      return {
        status: "degraded",
        version,
        extractorChecked: true,
        extractorOk: false,
        durationMs: elapsed(),
        note: "yt-dlp binary healthy; extractor budget exhausted",
        error: `yt-dlp canary timed out after ${totalBudgetMs}ms`,
      };
    }

    const probeExtractor = options.probeExtractor ?? defaultProbeYtdlpExtractor;
    const extractorRes = await raceWithBudget(
      probeExtractor({ url: extractorUrl, timeoutMs: remainingMs, signal: controller.signal })
    );
    if (!extractorRes.success) {
      return {
        status: "degraded",
        version,
        extractorChecked: true,
        extractorOk: false,
        durationMs: elapsed(),
        note: "yt-dlp binary healthy; YouTube extractor check failed",
        error: sanitizeCanaryError(extractorRes.error ?? "YouTube extractor check failed"),
      };
    }

    return {
      status: "pass",
      version,
      extractorChecked: true,
      extractorOk: true,
      durationMs: elapsed(),
    };
  } catch (error) {
    return {
      status: "fail",
      version: null,
      extractorChecked: Boolean(options.extractorUrl?.trim()),
      extractorOk: options.extractorUrl?.trim() ? false : null,
      durationMs: elapsed(),
      error: sanitizeCanaryError(error),
    };
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Evaluate broadcaster source contracts in isolation with bounded per-broadcaster budgets,
 * zero DB access, and secret/URL-free diagnostics. Caller supplies all candidate samples.
 */
export async function runSourceCanary(
  samples: Partial<Record<CanaryBroadcaster, ApiResultItem>>,
  options: RunSourceCanaryOptions = {}
): Promise<CanaryReport> {
  const requested = options.sources?.length ? options.sources : CANARY_BROADCASTERS;
  const broadcasters = [...new Set(requested.filter(isCanaryBroadcaster))];
  const cfg = {
    timeoutMs: clampInt(options.timeoutMs, 10_000, 1, 15_000),
    maxAttempts: clampInt(options.maxAttempts, 10, 1, 32),
    signal: options.signal,
  };
  const ytdlpOpts =
    options.ytdlp === true
      ? { timeoutMs: cfg.timeoutMs, signal: cfg.signal }
      : options.ytdlp
        ? { timeoutMs: cfg.timeoutMs, signal: cfg.signal, ...options.ytdlp }
        : null;

  const [results, ytdlp] = await Promise.all([
    Promise.all(
      broadcasters.map((b) =>
        evaluateBroadcaster(b, samples[b], options.modules?.[b] ?? DEFAULT_MODULES[b], cfg)
      )
    ),
    ytdlpOpts ? runYtdlpCanary(ytdlpOpts) : Promise.resolve(undefined),
  ]);
  const pass = results.filter((r) => r.status === "pass").length;
  const degraded = results.filter((r) => r.status === "degraded").length;
  return {
    generatedAt: new Date().toISOString(),
    summary: { total: results.length, pass, degraded, fail: results.length - pass - degraded },
    results,
    ...(ytdlp ? { ytdlp } : {}),
  };
}

/** Return `0` when all pass (or only degrade without `strict`); `1` on fail, empty report, or strict degraded. */
export function canaryExitCode(report: CanaryReport, strict = false): 0 | 1 {
  if (report.summary.total === 0 || report.summary.fail > 0) return 1;
  if (report.ytdlp?.status === "fail") return 1;
  if (strict && (report.summary.degraded > 0 || report.ytdlp?.status === "degraded")) return 1;
  return 0;
}
