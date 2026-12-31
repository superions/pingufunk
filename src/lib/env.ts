/**
 * Single Node-free owner for runtime environment variables and server secret names.
 *
 * File-based secret I/O (`*_FILE`) intentionally stays in server-only modules
 * (`src/lib/credential-settings.ts`, `scripts/database-config.mjs`) so this file
 * remains safely importable without pulling `node:fs` into shared/client graphs.
 */
import { CREDENTIAL_ENV } from "./settings-redaction";
import { isDownloadPathInput } from "./download-path-input";

/** All 19 server secret environment variables (each also supports a `*_FILE` sibling). */
export const SERVER_SECRET_ENVS = [
  ...Object.values(CREDENTIAL_ENV),
  "DATABASE_URL",
  "PINGUFUNK_UI_PASSWORD",
  "PINGUFUNK_FORWARD_AUTH_SECRET",
  "PINGUFUNK_TOKEN_SECRET",
  "PINGUFUNK_WEBHOOK_URL",
  "PINGUFUNK_WEBHOOK_TOKEN",
  "PINGUFUNK_PROXY_ORF_URL",
  "PINGUFUNK_PROXY_SRF_URL",
  "PINGUFUNK_PROXY_YOUTUBE_URL",
  "PINGUFUNK_YOUTUBE_PO_TOKEN",
] as const;

interface RuntimeEnvSpecEntry {
  readonly name: string;
  readonly category: "core" | "database" | "downloads" | "logging" | "metadata" | "security";
  readonly defaultValue: string;
  readonly description: string;
  readonly secret?: boolean;
  readonly supportsFile?: boolean;
}

/** Declarative catalog of all production runtime environment variables. */
export const RUNTIME_ENV_SPEC: readonly RuntimeEnvSpecEntry[] = [
  {
    name: "PINGUFUNK_PUBLIC_URL",
    category: "core",
    defaultValue: "(request origin)",
    description: "Public base URL (optional subpath) used for Newznab links, CSRF, and addurl.",
  },
  {
    name: "PINGUFUNK_WRITES_ENABLED",
    category: "core",
    defaultValue: "0",
    description: "Set to 1 to allow mutating API operations and download workers.",
  },
  {
    name: "PINGUFUNK_BOOT_QUEUE",
    category: "core",
    defaultValue: "0",
    description: "Set to 1 (with WRITES_ENABLED=1) to start background workers on boot.",
  },
  {
    name: "PINGUFUNK_AUTO_MIGRATE",
    category: "database",
    defaultValue: "0",
    description: "Set to 1 to run pending append-only migrations automatically on container boot.",
  },
  {
    name: "DATABASE_URL",
    category: "database",
    defaultValue: "file:./data/rundfunkarr.db",
    description: "Database connection URL (SQLite file: or PostgreSQL postgresql://).",
    secret: true,
    supportsFile: true,
  },
  {
    name: "DATABASE_PROVIDER",
    category: "database",
    defaultValue: "(inferred from DATABASE_URL)",
    description: "Optional strict assertion: sqlite or postgresql (must agree with URL).",
  },
  {
    name: "PINGUFUNK_CATALOGUE_SQLITE_PATH",
    category: "database",
    defaultValue: "<sqlite-dir>/catalogue.sqlite",
    description: "Override path for the local SQLite Filmliste catalogue database.",
  },
  {
    name: "DOWNLOAD_FOLDER_PATH",
    category: "downloads",
    defaultValue: "<cwd>/downloads (/downloads in Compose)",
    description:
      "Fallback base directory for completed downloads when DB download.path is unset (Compose mounts ./downloads:/downloads).",
  },
  {
    name: "DOWNLOAD_TEMP_PATH",
    category: "downloads",
    defaultValue: "<DOWNLOAD_FOLDER_PATH>/incomplete",
    description: "Temporary staging directory for active transfers.",
  },
  {
    name: "DOWNLOAD_FOLDER_PATH_MAPPING",
    category: "downloads",
    defaultValue: "(none)",
    description: "Optional container-to-host path mapping reported in SABnzbd history storage.",
  },
  {
    name: "PINGUFUNK_FFMPEG_PATH",
    category: "downloads",
    defaultValue: "./ffmpeg/ffmpeg",
    description: "Path to the FFmpeg binary.",
  },
  {
    name: "PINGUFUNK_FFPROBE_PATH",
    category: "downloads",
    defaultValue: "./ffmpeg/ffprobe",
    description: "Path to the FFprobe binary.",
  },
  {
    name: "PINGUFUNK_YTDLP_PATH",
    category: "downloads",
    defaultValue: "./ytdlp/yt-dlp",
    description:
      "Optional server-only path to the yt-dlp binary (empty uses bundled/auto-installed path).",
  },
  {
    name: "PINGUFUNK_WORKER_LEASE_TTL_MS",
    category: "downloads",
    defaultValue: "30000",
    description:
      "Download worker lease TTL in milliseconds (fixed 30000 in production; test-runtime override only).",
  },
  {
    name: "PINGUFUNK_WORKER_LEASE_MARGIN_MS",
    category: "downloads",
    defaultValue: "5000",
    description:
      "Lease safety margin before expiry in milliseconds (fixed 5000 in production; test-runtime override only).",
  },
  {
    name: "PINGUFUNK_WORKER_LEASE_HEARTBEAT_MS",
    category: "downloads",
    defaultValue: "5000",
    description:
      "Lease heartbeat renewal interval in milliseconds (fixed 5000 in production; test-runtime override only).",
  },
  {
    name: "LOG_LEVEL",
    category: "logging",
    defaultValue: "info",
    description: "Minimum log level: debug, info, warn, or error.",
  },
  {
    name: "LOG_FORMAT",
    category: "logging",
    defaultValue: "pretty",
    description: "Log output format: pretty or json.",
  },
  {
    name: "RULESETS_URL",
    category: "metadata",
    defaultValue: "(bundled data/rulesets.json)",
    description: "Optional HTTP(S) URL for refreshing matching rulesets.",
  },
  {
    name: "SHOWS_URL",
    category: "metadata",
    defaultValue: "(bundled data/shows.json)",
    description: "Optional HTTP(S) URL for refreshing curated local show metadata.",
  },
  {
    name: "PINGUFUNK_YOUTUBE_COOKIES_FILE",
    category: "security",
    defaultValue: "(unset)",
    description:
      "Optional path-only server setting pointing to an absolute, regular, non-symlink Netscape cookies.txt file passed to yt-dlp for YouTube.",
  },
  ...SERVER_SECRET_ENVS.filter((name) => name !== "DATABASE_URL").map(
    (name): RuntimeEnvSpecEntry => ({
      name,
      category: "security",
      defaultValue: "(unset)",
      description: `Server secret ${name} (also supports ${name}_FILE).`,
      secret: true,
      supportsFile: true,
    })
  ),
] as const;

interface ParsedPublicUrl {
  readonly origin: string;
  /** Normalized subpath with leading and trailing slash (e.g. "/" or "/pingufunk/"). */
  readonly basePath: string;
  /** Normalized URL without trailing slash (e.g. "https://host" or "https://host/pingufunk"). */
  readonly href: string;
  /** Normalized URL with trailing slash (e.g. "https://host/" or "https://host/pingufunk/"). */
  readonly baseHref: string;
  readonly protocol: "http:" | "https:";
}

/**
 * Parse `PINGUFUNK_PUBLIC_URL` cleanly with fail-closed validation.
 * In `strict` mode (Newznab link generation), a configured but malformed URL throws;
 * in non-strict mode (CSRF, cookie flags, `/api/system`, `addurl`), malformed values return `null`.
 */
export function getPublicUrl(options?: { strict?: boolean }): ParsedPublicUrl | null {
  const raw = process.env.PINGUFUNK_PUBLIC_URL;
  if (raw === undefined || raw === "") return null;

  const strict = Boolean(options?.strict);
  const candidate = strict ? raw : raw.trim();
  if (!candidate) return null;

  try {
    if (strict && raw.trim() !== raw) {
      throw new Error("Invalid public indexer URL");
    }
    const parsed = new URL(candidate);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password ||
      (strict && (parsed.search || parsed.hash))
    ) {
      throw new Error("Invalid public indexer URL");
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    const basePath = `${cleanPath}/`;
    return {
      origin: parsed.origin,
      basePath,
      href: `${parsed.origin}${cleanPath}`,
      baseHref: `${parsed.origin}${basePath}`,
      protocol: parsed.protocol,
    };
  } catch {
    if (strict) throw new Error("Invalid public indexer URL");
    return null;
  }
}

export function getDownloadFolderPathEnv(): string | undefined {
  const value = process.env.DOWNLOAD_FOLDER_PATH?.trim();
  return value || undefined;
}

export function getDownloadTempPath(basePath: string): string {
  const configured = process.env.DOWNLOAD_TEMP_PATH;
  if (configured) return configured;
  const normalizedBase = basePath.replace(/[/\\]+$/, "");
  return `${normalizedBase}/incomplete`;
}

export function getDownloadPathMapping(): string | undefined {
  return process.env.DOWNLOAD_FOLDER_PATH_MAPPING || undefined;
}

export function getCatalogueSqlitePath(): string | undefined {
  const value = process.env.PINGUFUNK_CATALOGUE_SQLITE_PATH?.trim();
  return value || undefined;
}

export function getToolBinaryPath(tool: "ffmpeg" | "ffprobe"): string | undefined {
  const value =
    tool === "ffmpeg" ? process.env.PINGUFUNK_FFMPEG_PATH : process.env.PINGUFUNK_FFPROBE_PATH;
  return value || undefined;
}

/**
 * Resolve optional server-only `PINGUFUNK_YTDLP_PATH` override fail-closed against
 * URL schemes or control characters (CWE-78 / CWE-427).
 */
export function getYtdlpPath(): string | undefined {
  const raw = process.env.PINGUFUNK_YTDLP_PATH;
  if (raw === undefined || raw === "") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !isDownloadPathInput(trimmed)) {
    throw new Error("Invalid PINGUFUNK_YTDLP_PATH configuration");
  }
  return trimmed;
}

/**
 * Resolve optional server-only `PINGUFUNK_YOUTUBE_COOKIES_FILE` path fail-closed against
 * relative paths, URL schemes, or control characters (symlink/regular-file enforcement runs
 * server-side via `O_RDONLY | O_NOFOLLOW` in `src/lib/youtube-auth.ts`).
 */
export function getYoutubeCookiesFilePath(): string | undefined {
  const raw = process.env.PINGUFUNK_YOUTUBE_COOKIES_FILE;
  if (raw === undefined || raw === "") return undefined;
  if (
    raw.trim() !== raw ||
    !isDownloadPathInput(raw) ||
    !(raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw))
  ) {
    throw new Error("Invalid PINGUFUNK_YOUTUBE_COOKIES_FILE configuration");
  }
  return raw;
}

export function getRulesetsUrl(): string | undefined {
  return process.env.RULESETS_URL || undefined;
}

export function getShowsUrl(): string | undefined {
  return process.env.SHOWS_URL || undefined;
}

export type LogLevel = "debug" | "info" | "warn" | "error";
type LogFormat = "pretty" | "json";

export function getLogConfig(): { level: LogLevel; format: LogFormat } {
  const rawLevel = process.env.LOG_LEVEL?.trim().toLowerCase();
  const level: LogLevel =
    rawLevel === "debug" || rawLevel === "warn" || rawLevel === "error" || rawLevel === "info"
      ? rawLevel
      : "info";
  const format: LogFormat =
    process.env.LOG_FORMAT?.trim().toLowerCase() === "json" ? "json" : "pretty";
  return { level, format };
}

export function isTestRuntime(): boolean {
  return process.env.NODE_ENV === "test" || process.env.VITEST === "true";
}

export function isVitestRuntime(): boolean {
  return process.env.VITEST === "true";
}
