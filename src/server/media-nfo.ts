import * as fs from "node:fs/promises";
import * as path from "node:path";
import { readBoundedProviderBytes } from "@/lib/bounded-provider-json";
import { safeFetch, type ProxyScope } from "@/lib/http-transport";
import { assertSafePublicDownloadTarget, BlockedTargetError } from "@/lib/ip-safety";
import { describeError, logger } from "@/lib/logger";
import { escapeXml } from "@/lib/xml";
import type { MediaChapterMarker, MkvContainerMetadata } from "@/types/provider";

/** Strict 5 MiB upper bound for opt-in cover-art artwork fetches. */
const MAX_COVER_ART_BYTES = 5 * 1024 * 1024;
const COVER_ART_TIMEOUT_MS = 10_000;
const COVER_ART_MAX_REDIRECTS = 3;

export type CoverArtMimeType = "image/jpeg" | "image/png" | "image/webp";

export interface StagedCoverArt {
  path: string;
  mimeType: CoverArtMimeType;
}

/** Verify image format from actual file magic bytes (never trusting HTTP Content-Type alone). */
export function detectCoverArtMimeFromBytes(bytes: Buffer): CoverArtMimeType | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function extensionForCoverMime(mimeType: CoverArtMimeType): string {
  switch (mimeType) {
    case "image/png":
      return ".png";
    case "image/webp":
      return ".webp";
    default:
      return ".jpg";
  }
}

/**
 * Download an opt-in cover-art image under strict SSRF, redirect, 5 MiB size, and image
 * MIME + magic-byte checks. Fails open (`null`) so optional artwork errors never fail a video.
 */
export async function stageCoverArtForDownload(
  thumbnailUrl: string | undefined,
  stagingDir: string,
  filename: string,
  signal?: AbortSignal,
  proxyScope?: ProxyScope
): Promise<StagedCoverArt | null> {
  if (!thumbnailUrl || !/^https?:/i.test(thumbnailUrl) || signal?.aborted) return null;

  const deadlineAt = Date.now() + COVER_ART_TIMEOUT_MS;
  let currentUrl = thumbnailUrl;

  try {
    for (let hop = 0; hop <= COVER_ART_MAX_REDIRECTS; hop++) {
      signal?.throwIfAborted();
      await assertSafePublicDownloadTarget(currentUrl);
      const remainingMs = Math.max(1, deadlineAt - Date.now());
      const hopSignal = AbortSignal.any([
        ...(signal ? [signal] : []),
        AbortSignal.timeout(remainingMs),
      ]);
      const response = await safeFetch(
        currentUrl,
        {
          redirect: "manual",
          headers: { Accept: "image/jpeg,image/png,image/webp;q=0.9,*/*;q=0.1" },
          signal: hopSignal,
        },
        { networkPolicy: "public", proxyScope }
      );

      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => {});
        const location = response.headers.get("location");
        if (!location || hop === COVER_ART_MAX_REDIRECTS) return null;
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }

      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return null;
      }

      const contentType = response.headers
        .get("content-type")
        ?.split(";", 1)[0]
        ?.trim()
        .toLowerCase();
      if (contentType && !contentType.startsWith("image/")) {
        void response.body?.cancel().catch(() => {});
        return null;
      }

      const bytes = await readBoundedProviderBytes(
        response,
        deadlineAt,
        MAX_COVER_ART_BYTES,
        hopSignal
      );
      const detectedMime = detectCoverArtMimeFromBytes(bytes);
      if (!detectedMime) return null;

      const ext = extensionForCoverMime(detectedMime);
      const coverPath = path.join(stagingDir, `.${filename}.cover${ext}`);
      await fs.writeFile(coverPath, bytes, { flag: "wx" });
      return { path: coverPath, mimeType: detectedMime };
    }
    return null;
  } catch (error) {
    if (error instanceof BlockedTargetError) {
      logger.warn("MediaMeta", "Blocked unsafe cover-art target URL; skipping cover embedding");
      return null;
    }
    if (!signal?.aborted) {
      logger.warn("MediaMeta", "Optional cover-art fetch failed; continuing without artwork", {
        ...describeError(error),
      });
    }
    return null;
  }
}

function escapeFfmetadataValue(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/([=;#\\])/g, "\\$1")
    .trim();
}

/** Format sanitized FFMETADATA1 chapter file content for lossless `-map_chapters` muxing. */
export function buildFfmetadataChapters(chapters: readonly MediaChapterMarker[]): string | null {
  const valid = chapters
    .filter(
      (ch) =>
        Number.isFinite(ch.startMs) &&
        Number.isFinite(ch.endMs) &&
        ch.startMs >= 0 &&
        ch.endMs > ch.startMs &&
        ch.title.trim().length > 0
    )
    .slice(0, 200);
  if (valid.length === 0) return null;

  const lines = [";FFMETADATA1"];
  for (const ch of valid) {
    lines.push(
      "[CHAPTER]",
      "TIMEBASE=1/1000",
      `START=${Math.round(ch.startMs)}`,
      `END=${Math.round(ch.endMs)}`,
      `title=${escapeFfmetadataValue(ch.title).slice(0, 200)}`
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Stage an optional FFMETADATA1 chapters file in the job staging directory. */
export async function stageFfmetadataChaptersFile(
  chapters: readonly MediaChapterMarker[] | undefined,
  stagingDir: string,
  filename: string
): Promise<string | null> {
  if (!chapters || chapters.length === 0) return null;
  const content = buildFfmetadataChapters(chapters);
  if (!content) return null;
  const filePath = path.join(stagingDir, `.${filename}.chapters.ffmeta`);
  await fs.writeFile(filePath, content, { encoding: "utf8", flag: "wx" });
  return filePath;
}

/**
 * Build a Kodi / Jellyfin / Plex compatible `.nfo` XML document (`<episodedetails>` when
 * season/episode coordinates exist, otherwise `<movie>`). All values are XML-escaped.
 */
export function buildKodiNfoXml(metadata: MkvContainerMetadata): string {
  const isEpisode =
    typeof metadata.season === "number" &&
    Number.isSafeInteger(metadata.season) &&
    typeof metadata.episode === "number" &&
    Number.isSafeInteger(metadata.episode);

  const rootTag = isEpisode ? "episodedetails" : "movie";
  const lines = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>', `<${rootTag}>`];
  const pushTag = (tag: string, value: string | number | undefined) => {
    if (value === undefined) return;
    const text = String(value).trim();
    if (!text) return;
    lines.push(`  <${tag}>${escapeXml(text)}</${tag}>`);
  };

  pushTag("title", metadata.episodeTitle ?? metadata.title);
  if (isEpisode) {
    pushTag("showtitle", metadata.show);
    pushTag("season", metadata.season);
    pushTag("episode", metadata.episode);
    pushTag("aired", metadata.date);
  } else {
    pushTag("premiered", metadata.date);
    if (metadata.date && /^\d{4}/.test(metadata.date)) {
      pushTag("year", metadata.date.slice(0, 4));
    }
  }
  pushTag("plot", metadata.description);
  pushTag("studio", metadata.broadcaster);

  lines.push(`</${rootTag}>`, "");
  return lines.join("\n");
}

/** Write a staged `.nfo` sidecar file inside `stagingDir` ready for atomic `moveIntoJobDir`. */
export async function stageNfoSidecarFile(
  stagingDir: string,
  filename: string,
  metadata: MkvContainerMetadata
): Promise<string> {
  const xml = buildKodiNfoXml(metadata);
  const nfoPath = path.join(stagingDir, `${filename}.nfo`);
  await fs.writeFile(nfoPath, xml, { encoding: "utf8", flag: "wx" });
  return nfoPath;
}
