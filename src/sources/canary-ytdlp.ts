import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import { bindOwnedProcessAbort, buildSafeChildEnv } from "@/lib/owned-process";
import { getConfiguredYtdlpPath } from "@/lib/ytdlp-binary";
import { clampCanaryInt, sanitizeCanaryError, type YtdlpCanaryResult } from "./canary-format";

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
  const totalBudgetMs = clampCanaryInt(options.timeoutMs, 8_000, 100, 15_000);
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
