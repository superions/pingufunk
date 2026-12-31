import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getCatalogueSqlitePath,
  getDownloadFolderPathEnv,
  getDownloadPathMapping,
  getDownloadTempPath,
  getLogConfig,
  getPublicUrl,
  getRulesetsUrl,
  getShowsUrl,
  getToolBinaryPath,
  getYoutubeCookiesFilePath,
  getYtdlpPath,
  isTestRuntime,
  isVitestRuntime,
  RUNTIME_ENV_SPEC,
  SERVER_SECRET_ENVS,
} from "./env";
import { redactText } from "./logger";
import { DEFAULT_PRODUCT_SETTINGS } from "./settings-schema";
import { CREDENTIAL_ENV, type CredentialSettingKey } from "./settings-redaction";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("central runtime env & secret registry (E3.1)", () => {
  it("parses PINGUFUNK_PUBLIC_URL with subpath normalization and rejects userinfo/invalid URLs", () => {
    vi.stubEnv("PINGUFUNK_PUBLIC_URL", "");
    expect(getPublicUrl()).toBeNull();

    vi.stubEnv("PINGUFUNK_PUBLIC_URL", "https://media.example.org/pingufunk///");
    expect(getPublicUrl()).toEqual({
      origin: "https://media.example.org",
      basePath: "/pingufunk/",
      href: "https://media.example.org/pingufunk",
      baseHref: "https://media.example.org/pingufunk/",
      protocol: "https:",
    });

    vi.stubEnv("PINGUFUNK_PUBLIC_URL", "http://localhost:3000/");
    expect(getPublicUrl({ strict: true })).toEqual({
      origin: "http://localhost:3000",
      basePath: "/",
      href: "http://localhost:3000",
      baseHref: "http://localhost:3000/",
      protocol: "http:",
    });

    for (const invalid of [
      "https://user:pass@media.example.org",
      "ftp://media.example.org",
      "not-a-url",
      "javascript:alert(1)",
    ]) {
      vi.stubEnv("PINGUFUNK_PUBLIC_URL", invalid);
      expect(getPublicUrl()).toBeNull();
      expect(() => getPublicUrl({ strict: true })).toThrow("Invalid public indexer URL");
    }

    vi.stubEnv("PINGUFUNK_PUBLIC_URL", " https://media.example.org ");
    expect(getPublicUrl()?.href).toBe("https://media.example.org");
    expect(() => getPublicUrl({ strict: true })).toThrow("Invalid public indexer URL");

    vi.stubEnv("PINGUFUNK_PUBLIC_URL", "https://media.example.org?token=1");
    expect(() => getPublicUrl({ strict: true })).toThrow("Invalid public indexer URL");
  });

  it("resolves download path, temp path, mapping, catalogue, tool binaries, and metadata URLs", () => {
    vi.stubEnv("DOWNLOAD_FOLDER_PATH", "");
    vi.stubEnv("DOWNLOAD_TEMP_PATH", "");
    vi.stubEnv("DOWNLOAD_FOLDER_PATH_MAPPING", "");
    expect(getDownloadFolderPathEnv()).toBeUndefined();
    expect(getDownloadTempPath("/srv/downloads/")).toBe("/srv/downloads/incomplete");
    expect(getDownloadPathMapping()).toBeUndefined();
    expect(DEFAULT_PRODUCT_SETTINGS["download.path"]).toBe("/downloads");

    vi.stubEnv("DOWNLOAD_FOLDER_PATH", " /data/media ");
    vi.stubEnv("DOWNLOAD_TEMP_PATH", "/fast-tmp/incomplete");
    vi.stubEnv("DOWNLOAD_FOLDER_PATH_MAPPING", "/host/media");
    expect(getDownloadFolderPathEnv()).toBe("/data/media");
    expect(getDownloadTempPath("/ignored")).toBe("/fast-tmp/incomplete");
    expect(getDownloadPathMapping()).toBe("/host/media");

    vi.stubEnv("PINGUFUNK_CATALOGUE_SQLITE_PATH", " /var/cache/catalogue.sqlite ");
    vi.stubEnv("PINGUFUNK_FFMPEG_PATH", "/usr/bin/ffmpeg");
    vi.stubEnv("PINGUFUNK_FFPROBE_PATH", "/usr/bin/ffprobe");
    vi.stubEnv("PINGUFUNK_YTDLP_PATH", " /usr/local/bin/yt-dlp ");
    vi.stubEnv("RULESETS_URL", "https://rules.example.invalid/rulesets.json");
    vi.stubEnv("SHOWS_URL", "https://shows.example.invalid/shows.json");
    expect(getCatalogueSqlitePath()).toBe("/var/cache/catalogue.sqlite");
    expect(getToolBinaryPath("ffmpeg")).toBe("/usr/bin/ffmpeg");
    expect(getToolBinaryPath("ffprobe")).toBe("/usr/bin/ffprobe");
    expect(getYtdlpPath()).toBe("/usr/local/bin/yt-dlp");
    expect(getRulesetsUrl()).toBe("https://rules.example.invalid/rulesets.json");
    expect(getShowsUrl()).toBe("https://shows.example.invalid/shows.json");

    vi.stubEnv("PINGUFUNK_YTDLP_PATH", "https://evil.example/yt-dlp");
    expect(() => getYtdlpPath()).toThrow("Invalid PINGUFUNK_YTDLP_PATH configuration");
    vi.stubEnv("PINGUFUNK_YTDLP_PATH", "");
    expect(getYtdlpPath()).toBeUndefined();

    vi.stubEnv("PINGUFUNK_YOUTUBE_COOKIES_FILE", "/run/secrets/youtube_cookies.txt");
    expect(getYoutubeCookiesFilePath()).toBe("/run/secrets/youtube_cookies.txt");
    vi.stubEnv("PINGUFUNK_YOUTUBE_COOKIES_FILE", "relative/cookies.txt");
    expect(() => getYoutubeCookiesFilePath()).toThrow(
      "Invalid PINGUFUNK_YOUTUBE_COOKIES_FILE configuration"
    );
    vi.stubEnv("PINGUFUNK_YOUTUBE_COOKIES_FILE", "");
    expect(getYoutubeCookiesFilePath()).toBeUndefined();
  });

  it("exposes log config defaults/overrides and runtime detection helpers", () => {
    vi.stubEnv("LOG_LEVEL", "invalid");
    vi.stubEnv("LOG_FORMAT", "pretty");
    expect(getLogConfig()).toEqual({ level: "info", format: "pretty" });

    vi.stubEnv("LOG_LEVEL", "WARN");
    vi.stubEnv("LOG_FORMAT", "JSON");
    expect(getLogConfig()).toEqual({ level: "warn", format: "json" });

    expect(isTestRuntime()).toBe(true);
    expect(isVitestRuntime()).toBe(true);
  });

  it("covers all 19 server secret envs in SERVER_SECRET_ENVS, RUNTIME_ENV_SPEC, and redactText", () => {
    expect(SERVER_SECRET_ENVS).toHaveLength(19);
    expect(new Set(SERVER_SECRET_ENVS).size).toBe(19);
    expect(SERVER_SECRET_ENVS).toContain("PINGUFUNK_FORWARD_AUTH_SECRET");
    expect(SERVER_SECRET_ENVS).toContain("PINGUFUNK_TOKEN_SECRET");
    expect(SERVER_SECRET_ENVS).toContain("PINGUFUNK_PROXY_ORF_URL");
    expect(SERVER_SECRET_ENVS).toContain("PINGUFUNK_PROXY_SRF_URL");
    expect(SERVER_SECRET_ENVS).toContain("PINGUFUNK_PROXY_YOUTUBE_URL");
    expect(SERVER_SECRET_ENVS).toContain("PINGUFUNK_YOUTUBE_PO_TOKEN");
    expect(SERVER_SECRET_ENVS).not.toContain("PINGUFUNK_YOUTUBE_COOKIES_FILE");

    for (const key of Object.keys(CREDENTIAL_ENV) as CredentialSettingKey[]) {
      expect(SERVER_SECRET_ENVS).toContain(CREDENTIAL_ENV[key]);
    }

    const specNames = new Set(RUNTIME_ENV_SPEC.map((entry) => entry.name));
    for (const secretName of SERVER_SECRET_ENVS) {
      expect(specNames.has(secretName)).toBe(true);
      const token = `synthetic-secret-${secretName.toLowerCase()}-value`;
      vi.stubEnv(secretName, token);
      expect(redactText(`leak ${token} end`)).toBe("leak [REDACTED] end");
      vi.unstubAllEnvs();
    }
  });
});
