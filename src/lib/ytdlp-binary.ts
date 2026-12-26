import { spawn } from "child_process";
import * as fs from "fs/promises";
import * as path from "path";
import { createHash } from "crypto";
import release from "./ytdlp-release.json" with { type: "json" };
import { getCredentialSetting, getSetting } from "@/lib/settings";
import { describeError, logger } from "@/lib/logger";
import { writesEnabled } from "@/lib/write-gate";

const isWindows = process.platform === "win32";
const APP_DIR = process.cwd();
const YTDLP_DIR = path.join(/*turbopackIgnore: true*/ APP_DIR, "ytdlp");
const YTDLP_PATH = path.join(YTDLP_DIR, isWindows ? "yt-dlp.exe" : "yt-dlp");

function releaseAsset(): keyof typeof release.sha256 {
  if (process.platform === "win32" && process.arch === "x64") return "yt-dlp.exe";
  if (process.platform === "darwin") return "yt-dlp_macos";
  if (process.platform === "linux" && ["x64", "arm64"].includes(process.arch)) {
    const report = process.report.getReport() as { header?: { glibcVersionRuntime?: string } };
    const prefix = report.header?.glibcVersionRuntime ? "yt-dlp_linux" : "yt-dlp_musllinux";
    return `${prefix}${process.arch === "arm64" ? "_aarch64" : ""}` as keyof typeof release.sha256;
  }
  throw new Error("Unsupported yt-dlp platform; configure download.ytdlpPath");
}

let installing: Promise<boolean> | null = null;

export async function getConfiguredYtdlpPath(): Promise<string> {
  const customPath = await getSetting("download.ytdlpPath");
  if (customPath && customPath.trim()) {
    return customPath.trim();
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
    const customPath = await getSetting("download.ytdlpPath");
    if (customPath && customPath.trim()) {
      logger.error("yt-dlp", `Custom path configured but not found: ${customPath}`);
      return false;
    }

    logger.info("yt-dlp", `Not found at ${ytdlpPath}. Starting download...`);
    if (!installing)
      installing = downloadYtdlp().finally(() => {
        installing = null;
      });
    return installing;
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

export async function testYtdlp(): Promise<{ success: boolean; version?: string; error?: string }> {
  const ytdlpExists = await ensureYtdlpExists();
  if (!ytdlpExists) {
    return { success: false, error: "yt-dlp not available" };
  }

  const ytdlpPath = await getConfiguredYtdlpPath();

  return new Promise((resolve) => {
    const proc = spawn(/*turbopackIgnore: true*/ ytdlpPath, ["--version"]);

    let stdout = "";

    proc.stdout.on("data", (data) => {
      stdout += data.toString();
    });

    proc.stderr.resume();

    proc.on("close", (code) => {
      if (code === 0 && stdout) {
        resolve({ success: true, version: stdout.trim() });
      } else {
        resolve({ success: false, error: `yt-dlp exited with code ${code}` });
      }
    });

    proc.on("error", () => {
      resolve({ success: false, error: "yt-dlp process failed" });
    });
  });
}

export async function testProxy(
  testUrl: string = "https://www.srf.ch"
): Promise<{ success: boolean; error?: string }> {
  const proxyUrl = await getYtdlpProxyUrl();
  if (!proxyUrl) {
    return { success: false, error: "No proxy configured" };
  }

  const ytdlpExists = await ensureYtdlpExists();
  if (!ytdlpExists) {
    return { success: false, error: "yt-dlp not available" };
  }

  const ytdlpPath = await getConfiguredYtdlpPath();

  return new Promise((resolve) => {
    let resolved = false;
    const proc = spawn(/*turbopackIgnore: true*/ ytdlpPath, [
      "--proxy",
      proxyUrl,
      "--simulate",
      "--no-warnings",
      testUrl,
    ]);

    const timeout = setTimeout(() => {
      if (resolved) return;
      resolved = true;
      proc.kill();
      resolve({ success: false, error: "Connection timeout" });
    }, 30000);

    proc.stderr.resume();

    proc.on("close", (code) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timeout);
      if (code === 0) {
        resolve({ success: true });
      } else {
        resolve({ success: false, error: `Connection failed (code ${code})` });
      }
    });

    proc.on("error", () => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timeout);
      resolve({ success: false, error: "yt-dlp process failed" });
    });
  });
}
