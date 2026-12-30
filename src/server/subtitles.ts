import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getCatalogueStore } from "@/catalogue/store";
import { inferMediaProxyScope } from "@/lib/http-transport";
import { isLoopbackTestHttpUrl, isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import { normalizeLanguageIso639_2 } from "@/lib/languages";
import { describeError, logger } from "@/lib/logger";
import { convertSubtitleToSrt, MAX_SUBTITLE_BYTES } from "@/lib/subtitle-convert";
import { getStoredEnrichment } from "@/sources/enrichment-store";
import {
  inferDirectSubtitleFormat,
  type SourceSubtitleFormat,
  type SourceSubtitleTrack,
} from "@/sources/types";
import type { StagedSubtitleTrack } from "@/types/provider";
import { fetchHlsWebVttAsSrt, fetchSafeSubtitleBytes } from "./hls-subtitles";

export type { StagedSubtitleTrack };

const MAX_SUBTITLE_TRACKS = 6;
const SUBTITLE_TIMEOUT_MS = 15_000;

function isSafeSubtitleUrl(raw: string): boolean {
  if (!raw || /\s/.test(raw)) return false;
  try {
    const url = new URL(raw);
    const loopbackTest = isLoopbackTestHttpUrl(url);
    if (url.protocol !== "https:" && !loopbackTest) return false;
    if (!loopbackTest && isPrivateOrLoopbackHostname(url.hostname)) return false;
    return !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

function isHlsSubtitleTrack(track: SourceSubtitleTrack): boolean {
  if (track.format === "hls") return true;
  try {
    return /\.m3u8$/i.test(new URL(track.url).pathname);
  } catch {
    return false;
  }
}

function sanitizeSubtitleTrack(entry: unknown): SourceSubtitleTrack | null {
  if (!entry || typeof entry !== "object") return null;
  const candidate = entry as Record<string, unknown>;
  if (typeof candidate.url !== "string" || !isSafeSubtitleUrl(candidate.url)) return null;
  const lang =
    typeof candidate.language === "string"
      ? (normalizeLanguageIso639_2(candidate.language) ?? "deu")
      : "deu";
  const isM3u8 = /\.m3u8$/i.test(new URL(candidate.url).pathname);
  const format: SourceSubtitleFormat =
    candidate.format === "hls" || isM3u8
      ? "hls"
      : candidate.format === "vtt" ||
          candidate.format === "ttml" ||
          candidate.format === "xml" ||
          candidate.format === "srt"
        ? candidate.format
        : inferDirectSubtitleFormat(candidate.url);
  return {
    url: candidate.url,
    language: lang,
    format,
    ...(candidate.hearingImpaired === true ? { hearingImpaired: true } : {}),
    ...(candidate.forced === true ? { forced: true } : {}),
    ...(typeof candidate.label === "string" && candidate.label.trim()
      ? { label: candidate.label.trim() }
      : {}),
  };
}

function parseStoredSubtitleTracks(extraJson: string | null): SourceSubtitleTrack[] {
  if (!extraJson) return [];
  try {
    const parsed = JSON.parse(extraJson) as { subtitleTracks?: unknown };
    if (!Array.isArray(parsed.subtitleTracks)) return [];
    const output: SourceSubtitleTrack[] = [];
    for (const entry of parsed.subtitleTracks) {
      const track = sanitizeSubtitleTrack(entry);
      if (track) output.push(track);
    }
    return output;
  } catch {
    return [];
  }
}

/**
 * Resolve subtitle candidates at download time:
 * 1. Fresh transfer-resolved tracks (`TransferResult.subtitleTracks` from YouTube/HLS),
 * 2. Local `SourceEnrichment.extraJson.subtitleTracks`,
 * 3. `CatalogueStore.urlSubtitle` fallback.
 */
async function resolveSubtitleCandidates(
  downloadUrl: string,
  prefetchedCatalogueSubtitleUrl?: string | null,
  freshSubtitleTracks?: readonly SourceSubtitleTrack[]
): Promise<SourceSubtitleTrack[]> {
  const candidates: SourceSubtitleTrack[] = [];
  const seen = new Set<string>();

  const addTrack = (track: SourceSubtitleTrack | null) => {
    if (!track || seen.has(track.url) || candidates.length >= MAX_SUBTITLE_TRACKS) return;
    seen.add(track.url);
    candidates.push(track);
  };

  if (freshSubtitleTracks?.length) {
    for (const track of freshSubtitleTracks) {
      addTrack(sanitizeSubtitleTrack(track));
    }
    if (candidates.length >= MAX_SUBTITLE_TRACKS) return candidates;
  }

  const stored = await getStoredEnrichment(downloadUrl);
  if (stored?.extraJson) {
    for (const track of parseStoredSubtitleTracks(stored.extraJson)) {
      addTrack(track);
      if (candidates.length >= MAX_SUBTITLE_TRACKS) return candidates;
    }
  }

  try {
    const catalogueSubtitle =
      prefetchedCatalogueSubtitleUrl !== undefined
        ? prefetchedCatalogueSubtitleUrl
        : await getCatalogueStore().findSubtitleUrlByVideoUrl(downloadUrl);
    if (catalogueSubtitle && isSafeSubtitleUrl(catalogueSubtitle) && !seen.has(catalogueSubtitle)) {
      const isM3u8 = /\.m3u8$/i.test(new URL(catalogueSubtitle).pathname);
      addTrack({
        url: catalogueSubtitle,
        language: "deu",
        format: isM3u8 ? "hls" : inferDirectSubtitleFormat(catalogueSubtitle),
      });
    }
  } catch {
    /* Catalogue lookup is an optional fallback; never block download completion. */
  }

  return candidates.slice(0, MAX_SUBTITLE_TRACKS);
}

/**
 * Download and convert optional subtitle tracks (direct TTML/VTT/SRT and segmented HLS `.m3u8`
 * WebVTT playlists) into the job staging directory. Failures on individual tracks are logged as
 * warnings and never fail the video download.
 */
export async function stageSubtitlesForDownload(
  downloadUrl: string,
  stagingDirectory: string,
  baseFilename: string,
  signal?: AbortSignal,
  prefetchedCatalogueSubtitleUrl?: string | null,
  freshSubtitleTracks?: readonly SourceSubtitleTrack[]
): Promise<StagedSubtitleTrack[]> {
  signal?.throwIfAborted();
  const candidates = await resolveSubtitleCandidates(
    downloadUrl,
    prefetchedCatalogueSubtitleUrl,
    freshSubtitleTracks
  );
  if (candidates.length === 0) return [];

  const staged: StagedSubtitleTrack[] = [];
  for (let idx = 0; idx < candidates.length; idx++) {
    const candidate = candidates[idx];
    if (signal?.aborted) break;
    try {
      const proxyScope = inferMediaProxyScope(downloadUrl) ?? inferMediaProxyScope(candidate.url);
      let srt: string;
      if (isHlsSubtitleTrack(candidate)) {
        srt = await fetchHlsWebVttAsSrt(candidate.url, {
          signal,
          proxyScope,
        });
      } else {
        const deadlineAt = Date.now() + SUBTITLE_TIMEOUT_MS;
        const { bytes } = await fetchSafeSubtitleBytes(candidate.url, {
          maxBytes: MAX_SUBTITLE_BYTES,
          deadlineAt,
          signal,
          proxyScope,
          accept: "text/vtt,application/ttml+xml,application/xml,text/xml,*/*;q=0.1",
          maxRetries: 1,
        });
        const formatHint = candidate.format === "hls" ? undefined : candidate.format;
        srt = convertSubtitleToSrt(bytes, formatHint);
      }

      const stagedPath = path.join(
        stagingDirectory,
        `.${baseFilename}.sub-${idx}.${candidate.language}.srt`
      );
      await fs.writeFile(stagedPath, srt, { encoding: "utf8", flag: "wx" });
      staged.push({
        path: stagedPath,
        language: normalizeLanguageIso639_2(candidate.language) ?? "deu",
        hearingImpaired: Boolean(candidate.hearingImpaired),
        forced: Boolean(candidate.forced),
        ...(candidate.label ? { label: candidate.label } : {}),
      });
    } catch (error) {
      if (signal?.aborted) break;
      logger.warn("Subtitles", "Optional subtitle download/parse failed; keeping video download", {
        language: candidate.language,
        format: candidate.format,
        ...describeError(error),
      });
    }
  }
  return staged;
}

/** Compute Arr-compatible sidecar `.srt` filenames (`<base>.<lang>[.sdh|.forced][.N].srt`). */
export function buildSidecarSubtitleFilenames(
  baseFilename: string,
  tracks: StagedSubtitleTrack[]
): Array<{ track: StagedSubtitleTrack; filename: string }> {
  const used = new Map<string, number>();
  return tracks.map((track) => {
    const flags = [
      track.language,
      ...(track.hearingImpaired ? ["sdh"] : []),
      ...(track.forced ? ["forced"] : []),
    ].join(".");
    const count = (used.get(flags) ?? 0) + 1;
    used.set(flags, count);
    const suffix = count === 1 ? flags : `${flags}.${count}`;
    return { track, filename: `${baseFilename}.${suffix}.srt` };
  });
}
