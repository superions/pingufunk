import { spawn } from "child_process";
import * as fs from "fs/promises";
import * as path from "path";
import { createHash } from "crypto";
import release from "./ytdlp-release.json" with { type: "json" };
import { getYtdlpPath } from "@/lib/env";
import { getCredentialSetting, readLegacySettingRaw } from "@/lib/settings";
import { describeError, logger } from "@/lib/logger";
import { bindOwnedProcessAbort, buildSafeChildEnv } from "@/lib/owned-process";
import { createProcessSingleton } from "@/lib/process-singleton";
import { writesEnabled } from "@/lib/write-gate";

const isWindows = process.platform === "win32";
const APP_DIR = process.cwd();
const YTDLP_DIR = path.join(/*turbopackIgnore: true*/ APP_DIR, "ytdlp");
const YTDLP_PATH = path.join(YTDLP_DIR, isWindows ? "yt-dlp.exe" : "yt-dlp");
const YTDLP_VERSION_TIMEOUT_MS = 10_000;
const YTDLP_PROXY_TIMEOUT_MS = 30_000;
const MAX_VERSION_STDOUT_BYTES = 1024;

/** Hardened baseline yt-dlp CLI flags disabling user configs, plugins, remote components, self-updates, and caches. */
export function buildBaseYtdlpArgs(): string[] {
  return [
    "--ignore-config",
    "--no-plugin-dirs",
    "--no-remote-components",
    "--no-update",
    "--no-cache-dir",
  ];
}

function releaseAsset(): keyof typeof release.sha256 {
  if (process.platform === "win32" && process.arch === "x64") return "yt-dlp.exe";
  if (process.platform === "darwin") return "yt-dlp_macos";
  if (process.platform === "linux" && ["x64", "arm64"].includes(process.arch)) {
    const report = process.report.getReport() as { header?: { glibcVersionRuntime?: string } };
    const prefix = report.header?.glibcVersionRuntime ? "yt-dlp_linux" : "yt-dlp_musllinux";
    return `${prefix}${process.arch === "arm64" ? "_aarch64" : ""}` as keyof typeof release.sha256;
  }
  throw new Error("Unsupported yt-dlp platform; configure PINGUFUNK_YTDLP_PATH");
}

function getInstallState(): { installing: Promise<boolean> | null; legacyDbWarned: boolean } {
  return createProcessSingleton("ytdlp.binary", () => ({
    installing: null,
    legacyDbWarned: false,
  }));
}

async function warnIgnoredLegacyDbYtdlpPath(): Promise<void> {
  const state = getInstallState();
  if (state.legacyDbWarned) return;
  state.legacyDbWarned = true;
  if (typeof readLegacySettingRaw !== "function") return;
  try {
    const legacy = await readLegacySettingRaw("download.ytdlpPath");
    if (legacy && legacy.trim()) {
      logger.warn(
        "yt-dlp",
        "Ignoring deprecated database setting download.ytdlpPath; configure PINGUFUNK_YTDLP_PATH in the server environment instead"
      );
    }
  } catch {
    /* Non-fatal: never block binary resolution on a legacy warning lookup. */
  }
}

export async function getConfiguredYtdlpPath(): Promise<string> {
  await warnIgnoredLegacyDbYtdlpPath();
  const customPath = getYtdlpPath();
  if (customPath) {
    return customPath;
  }
  return YTDLP_PATH;
}

export async function getYtdlpProxyUrl(): Promise<string | null> {
  const proxyUrl = await getCredentialSetting("download.proxyUrl");
  if (!proxyUrl?.trim()) return null;
  const parsed = new URL(proxyUrl.trim());
  if (
    !["http:", "https:", "socks4:", "socks4a:", "socks5:", "socks5h:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password
  ) {
    throw new Error("Unsupported proxy configuration");
  }
  return proxyUrl.trim();
}

export async function ensureYtdlpExists(): Promise<boolean> {
  const ytdlpPath = await getConfiguredYtdlpPath();

  try {
    await fs.access(ytdlpPath);
    logger.info("yt-dlp", `Already exists at ${ytdlpPath}`);
    return true;
  } catch {
    if (!writesEnabled()) return false;
    const customPath = getYtdlpPath();
    if (customPath) {
      logger.error("yt-dlp", `Custom path configured but not found: ${customPath}`);
      return false;
    }

    logger.info("yt-dlp", `Not found at ${ytdlpPath}. Starting download...`);
    const state = getInstallState();
    if (!state.installing)
      state.installing = downloadYtdlp().finally(() => {
        state.installing = null;
      });
    return state.installing;
  }
}

async function downloadYtdlp(): Promise<boolean> {
  const temporaryPath = `${YTDLP_PATH}.tmp`;
  try {
    const asset = releaseAsset();
    const downloadUrl = `https://github.com/yt-dlp/yt-dlp/releases/download/${release.version}/${asset}`;
    await fs.mkdir(YTDLP_DIR, { recursive: true });

    logger.info("yt-dlp", "Downloading verified release asset");
    const response = await fetch(downloadUrl, { signal: AbortSignal.timeout(120000) });

    if (!response.ok || !response.body) {
      throw new Error(`Failed to download yt-dlp: ${response.statusText}`);
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash("sha256").update(bytes).digest("hex") !== release.sha256[asset]) {
      throw new Error("yt-dlp checksum mismatch");
    }
    await fs.writeFile(temporaryPath, bytes, { mode: 0o755 });
    await fs.rename(temporaryPath, YTDLP_PATH);
    logger.info("yt-dlp", `Successfully installed at ${YTDLP_PATH}`);

    return true;
  } catch (error) {
    await fs.unlink(temporaryPath).catch(() => {});
    logger.error("yt-dlp", "Error during download", describeError(error));
    return false;
  }
}

async function hasYtdlpBinary(allowInstall: boolean): Promise<string | null> {
  const ytdlpPath = await getConfiguredYtdlpPath();
  if (!allowInstall) {
    return fs.access(ytdlpPath).then(
      () => ytdlpPath,
      () => null
    );
  }
  const exists = await ensureYtdlpExists();
  return exists ? ytdlpPath : null;
}

export async function testYtdlp(options?: {
  allowInstall?: boolean;
}): Promise<{ success: boolean; version?: string; error?: string }> {
  const ytdlpPath = await hasYtdlpBinary(options?.allowInstall ?? true);
  if (!ytdlpPath) {
    return { success: false, error: "yt-dlp not available" };
  }

  return new Promise((resolve) => {
    let settled = false;
    const controller = new AbortController();
    const proc = spawn(/*turbopackIgnore: true*/ ytdlpPath, ["--version"], {
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
      env: buildSafeChildEnv(),
    });
    bindOwnedProcessAbort(proc, controller.signal);

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      controller.abort(new Error("yt-dlp version timeout"));
      resolve({ success: false, error: "yt-dlp timed out" });
    }, YTDLP_VERSION_TIMEOUT_MS);
    timeout.unref?.();

    let stdout = "";
    proc.stdout?.on("data", (data: Buffer | string) => {
      if (stdout.length < MAX_VERSION_STDOUT_BYTES) {
        stdout += data.toString().slice(0, MAX_VERSION_STDOUT_BYTES - stdout.length);
      }
    });

    proc.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (code === 0 && stdout.trim()) {
        resolve({ success: true, version: stdout.trim() });
      } else {
        resolve({ success: false, error: `yt-dlp exited with code ${code}` });
      }
    });

    proc.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve({ success: false, error: "yt-dlp process failed" });
    });
  });
}

export async function testProxy(
  testUrl: string = "https://www.srf.ch",
  options?: { allowInstall?: boolean }
): Promise<{ success: boolean; error?: string }> {
  const proxyUrl = await getYtdlpProxyUrl();
  if (!proxyUrl) {
    return { success: false, error: "No proxy configured" };
  }

  const ytdlpPath = await hasYtdlpBinary(options?.allowInstall ?? true);
  if (!ytdlpPath) {
    return { success: false, error: "yt-dlp not available" };
  }

  return new Promise((resolve) => {
    let settled = false;
    const controller = new AbortController();
    const proc = spawn(
      /*turbopackIgnore: true*/ ytdlpPath,
      [...buildBaseYtdlpArgs(), "--proxy", proxyUrl, "--simulate", "--no-warnings", "--", testUrl],
      {
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "ignore", "ignore"],
        env: buildSafeChildEnv(),
      }
    );
    bindOwnedProcessAbort(proc, controller.signal);

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      controller.abort(new Error("Proxy test timeout"));
      resolve({ success: false, error: "Connection timeout" });
    }, YTDLP_PROXY_TIMEOUT_MS);
    timeout.unref?.();

    proc.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (code === 0) {
        resolve({ success: true });
      } else {
        resolve({ success: false, error: `Connection failed (code ${code})` });
      }
    });

    proc.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve({ success: false, error: "yt-dlp process failed" });
    });
  });
}
