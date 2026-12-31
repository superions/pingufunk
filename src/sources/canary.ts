import { HttpRequestBudget } from "@/lib/fetch-retry";
import { productSettingsContext } from "@/lib/product-settings-context";
import { DEFAULT_PRODUCT_SETTINGS } from "@/lib/settings-schema";
import type { ApiResultItem } from "@/types";
import {
  CANARY_BROADCASTERS,
  clampCanaryInt,
  classifyCanaryFacts,
  makeCanaryFail,
  sanitizeCanaryError,
  type CanaryBroadcaster,
  type CanaryReport,
  type CanarySourceResult,
} from "./canary-format";
import { runYtdlpCanary, type RunYtdlpCanaryOptions } from "./canary-ytdlp";
import { sourceModules } from "./modules";
import type { SourceModule } from "./types";

export { CANARY_BROADCASTERS, type CanaryBroadcaster, type CanaryReport } from "./canary-format";
export { runYtdlpCanary } from "./canary-ytdlp";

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

async function evaluateBroadcaster(
  broadcaster: CanaryBroadcaster,
  sample: ApiResultItem | undefined,
  mod: SourceModule,
  cfg: { timeoutMs: number; maxAttempts: number; signal?: AbortSignal }
): Promise<CanarySourceResult> {
  const started = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - started));
  const fail = (detail: { note?: string; error?: string }) =>
    makeCanaryFail(broadcaster, mod.id, elapsed(), detail);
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
    return classifyCanaryFacts(broadcaster, mod.id, await Promise.race([run, timeout]), elapsed());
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
    timeoutMs: clampCanaryInt(options.timeoutMs, 10_000, 1, 15_000),
    maxAttempts: clampCanaryInt(options.maxAttempts, 10, 1, 32),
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
