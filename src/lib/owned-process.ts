import { spawn, type ChildProcess } from "node:child_process";

const SAFE_CHILD_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
] as const;

const WINDOWS_SAFE_CHILD_ENV_KEYS = ["SYSTEMROOT", "COMSPEC", "PATHEXT"] as const;
const QA_OWNER_PATTERN = /^\d+-\d+$/;

/**
 * Build an explicit allowlisted environment for media/decompression subprocesses
 * so `DATABASE_URL` and all server secrets never leak into `yt-dlp`, `ffmpeg`, `ffprobe`, or `xz`.
 * When `options.proxyUrl` is provided, injects `HTTP_PROXY`/`HTTPS_PROXY` into the child
 * environment instead of exposing proxy credentials in `/proc/<pid>/cmdline` CLI arguments.
 */
export function buildSafeChildEnv(
  baseEnv: Record<string, string | undefined> = process.env,
  options?: { proxyUrl?: string | null }
): NodeJS.ProcessEnv {
  const safe: Record<string, string | undefined> = {};
  for (const key of SAFE_CHILD_ENV_KEYS) {
    if (baseEnv[key] !== undefined) safe[key] = baseEnv[key];
  }
  if (process.platform === "win32") {
    for (const key of WINDOWS_SAFE_CHILD_ENV_KEYS) {
      if (baseEnv[key] !== undefined) safe[key] = baseEnv[key];
    }
  }
  // Forward only the non-secret synthetic QA harness markers when running the isolated YouTube container smoke.
  if (
    baseEnv.PINGUFUNK_ARR_QA_YOUTUBE === "1" &&
    QA_OWNER_PATTERN.test(baseEnv.PINGUFUNK_MEDIA_QA_OWNER ?? "")
  ) {
    safe.PINGUFUNK_ARR_QA_YOUTUBE = "1";
    safe.PINGUFUNK_MEDIA_QA_OWNER = baseEnv.PINGUFUNK_MEDIA_QA_OWNER;
  }
  const proxyUrl = options?.proxyUrl?.trim();
  if (proxyUrl) {
    safe.HTTP_PROXY = proxyUrl;
    safe.HTTPS_PROXY = proxyUrl;
    safe.http_proxy = proxyUrl;
    safe.https_proxy = proxyUrl;
  }
  return safe as NodeJS.ProcessEnv;
}

/** Target only the process group we spawned, never a binary-name pattern. */
export function bindOwnedProcessAbort(child: ChildProcess, signal?: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const kill = (force: boolean) => {
    if (child.pid && process.platform !== "win32") {
      try {
        process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM");
      } catch {
        child.kill(force ? "SIGKILL" : "SIGTERM");
      }
    } else if (child.pid && process.platform === "win32") {
      const cleanup = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true,
        env: buildSafeChildEnv(),
      });
      const limit = setTimeout(() => cleanup.kill("SIGKILL"), 1000);
      cleanup.once("error", () => child.kill("SIGKILL"));
      cleanup.once("close", () => clearTimeout(limit));
      limit.unref();
    } else child.kill(force ? "SIGKILL" : "SIGTERM");
  };
  const terminate = () => {
    if (timer) return;
    kill(false);
    timer = setTimeout(() => kill(true), 2000);
    timer.unref();
  };
  const dispose = () => {
    // The leader can exit before its spawned mux child. Finish this exact
    // terminated group too, rather than leaving descendants behind on close.
    if (timer) kill(true);
    clearTimeout(timer);
    timer = undefined;
    signal?.removeEventListener("abort", terminate);
  };
  child.once("close", dispose);
  child.once("error", dispose);
  signal?.addEventListener("abort", terminate, { once: true });
  if (signal?.aborted) terminate();
  // Termination requests are not completion; callers await the child's close.
  return { terminate, dispose };
}
