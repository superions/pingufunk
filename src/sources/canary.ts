import { HttpRequestBudget } from "@/lib/fetch-retry";
import { describeError, redactText } from "@/lib/logger";
import { productSettingsContext } from "@/lib/product-settings-context";
import { DEFAULT_PRODUCT_SETTINGS } from "@/lib/settings-schema";
import type { ApiResultItem } from "@/types";
import { ardSource } from "./ard";
import { arteSource } from "./arte";
import { orfSource } from "./orf";
import { srfSource } from "./srf";
import type { SourceFacts, SourceModule, SourceModuleId } from "./types";
import { zdfSource } from "./zdf";

export const CANARY_BROADCASTERS = ["ard", "zdf", "3sat", "arte", "srf", "orf"] as const;
export type CanaryBroadcaster = (typeof CANARY_BROADCASTERS)[number];
export type CanaryStatus = "pass" | "degraded" | "fail";

export interface CanarySourceResult {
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
}

export interface RunSourceCanaryOptions {
  sources?: readonly CanaryBroadcaster[];
  /** Per-broadcaster timeout in ms; clamped to HttpRequestBudget's [1, 15_000] ms ceiling. */
  timeoutMs?: number;
  /** Per-broadcaster HTTP attempt cap; clamped to HttpRequestBudget's [1, 32] ceiling. */
  maxAttempts?: number;
  signal?: AbortSignal;
  modules?: Partial<Record<CanaryBroadcaster, SourceModule>>;
}

const URL_RE =
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+|(?:^|(?<=[\s"'(<]))\/\/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:\/[^\s"'<>]*)?/gi;
const QUERY_RE = /[?&][A-Za-z0-9_.-]+=[^\s"'<>]+/g;
const AUTH_HEADER_RE =
  /\b((?:proxy-)?authorization|api-auth|x-api-key|x-auth-token|x-token)(\s*[:=]\s*)(?:(?:basic|bearer|token|digest)\s+)?[^\s,"';}]+/gi;
const COOKIE_RE = /\b((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/gi;
const UNVERIFIED_LANGS = new Set(["und", "unknown", "mul", "multi", "zxx"]);

const DEFAULT_MODULES: Readonly<Record<CanaryBroadcaster, SourceModule>> = {
  ard: ardSource,
  zdf: zdfSource,
  "3sat": zdfSource,
  arte: arteSource,
  srf: srfSource,
  orf: orfSource,
};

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
  const results = await Promise.all(
    broadcasters.map((b) =>
      evaluateBroadcaster(b, samples[b], options.modules?.[b] ?? DEFAULT_MODULES[b], cfg)
    )
  );
  const pass = results.filter((r) => r.status === "pass").length;
  const degraded = results.filter((r) => r.status === "degraded").length;
  return {
    generatedAt: new Date().toISOString(),
    summary: { total: results.length, pass, degraded, fail: results.length - pass - degraded },
    results,
  };
}

/** Return `0` when all pass (or only degrade without `strict`); `1` on fail, empty report, or strict degraded. */
export function canaryExitCode(report: CanaryReport, strict = false): 0 | 1 {
  if (report.summary.total === 0 || report.summary.fail > 0) return 1;
  return strict && report.summary.degraded > 0 ? 1 : 0;
}
