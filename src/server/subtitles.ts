import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getCatalogueStore } from "@/catalogue/store";
import { readBoundedProviderBytes } from "@/lib/bounded-provider-json";
import { fetchWithRetry, HttpRequestBudget } from "@/lib/fetch-retry";
import { isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import { normalizeLanguageIso639_2 } from "@/lib/languages";
import { describeError, logger } from "@/lib/logger";
import { convertSubtitleToSrt, MAX_SUBTITLE_BYTES } from "@/lib/subtitle-convert";
import { getStoredEnrichment } from "@/sources/enrichment-store";
import type { SourceSubtitleFormat, SourceSubtitleTrack } from "@/sources/types";

const MAX_SUBTITLE_TRACKS = 6;
const SUBTITLE_TIMEOUT_MS = 15_000;

export interface StagedSubtitleTrack {
  path: string;
  language: string;
  hearingImpaired: boolean;
  forced: boolean;
  label?: string;
}

function isSafeSubtitleUrl(raw: string): boolean {
  if (!raw || /\s/.test(raw)) return false;
  try {
    const url = new URL(raw);
    const loopbackTest = isLoopbackTestHttpUrl(url);
    if (url.protocol !== "https:" && !loopbackTest) return false;
    if (!loopbackTest && isPrivateOrLoopbackHostname(url.hostname)) return false;
    return !url.username && !url.password && !url.hash && !/\.m3u8$/i.test(url.pathname);
  } catch {
    return false;
  }
}

/** Allow loopback HTTP only inside explicit synthetic Vitest suites; production accepts HTTPS only. */
function isLoopbackTestHttpUrl(url: URL): boolean {
  return (
    process.env.VITEST === "true" &&
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "localhost")
  );
}

function parseStoredSubtitleTracks(extraJson: string | null): SourceSubtitleTrack[] {
  if (!extraJson) return [];
  try {
    const parsed = JSON.parse(extraJson) as { subtitleTracks?: unknown };
    if (!Array.isArray(parsed.subtitleTracks)) return [];
    const output: SourceSubtitleTrack[] = [];
    for (const entry of parsed.subtitleTracks) {
      if (!entry || typeof entry !== "object") continue;
      const candidate = entry as Record<string, unknown>;
      if (typeof candidate.url !== "string" || !isSafeSubtitleUrl(candidate.url)) continue;
      const lang =
        typeof candidate.language === "string"
          ? (normalizeLanguageIso639_2(candidate.language) ?? "deu")
          : "deu";
      const format: SourceSubtitleFormat =
        candidate.format === "vtt" ||
        candidate.format === "ttml" ||
        candidate.format === "xml" ||
        candidate.format === "srt"
          ? candidate.format
          : "xml";
      output.push({
        url: candidate.url,
        language: lang,
        format,
        ...(candidate.hearingImpaired === true ? { hearingImpaired: true } : {}),
        ...(candidate.forced === true ? { forced: true } : {}),
        ...(typeof candidate.label === "string" && candidate.label.trim()
          ? { label: candidate.label.trim() }
          : {}),
      });
    }
    return output;
  } catch {
    return [];
  }
}

function inferFormatFromUrl(url: string): "vtt" | "ttml" | "xml" | "srt" {
  const lower = url.toLowerCase();
  if (lower.includes(".vtt")) return "vtt";
  if (lower.includes(".srt")) return "srt";
  if (lower.includes("ttml")) return "ttml";
  return "xml";
}

/**
 * Resolve subtitle candidates at download time from local `SourceEnrichment` with
 * fallback to `CatalogueStore.urlSubtitle` — zero release-token bloat.
 */
export async function resolveSubtitleCandidates(
  downloadUrl: string,
  prefetchedCatalogueSubtitleUrl?: string | null
): Promise<SourceSubtitleTrack[]> {
  const candidates: SourceSubtitleTrack[] = [];
  const seen = new Set<string>();

  const stored = await getStoredEnrichment(downloadUrl);
  if (stored?.extraJson) {
    for (const track of parseStoredSubtitleTracks(stored.extraJson)) {
      if (seen.has(track.url)) continue;
      seen.add(track.url);
      candidates.push(track);
      if (candidates.length >= MAX_SUBTITLE_TRACKS) return candidates;
    }
  }

  try {
    const catalogueSubtitle =
      prefetchedCatalogueSubtitleUrl !== undefined
        ? prefetchedCatalogueSubtitleUrl
        : await getCatalogueStore().findSubtitleUrlByVideoUrl(downloadUrl);
    if (catalogueSubtitle && isSafeSubtitleUrl(catalogueSubtitle) && !seen.has(catalogueSubtitle)) {
      candidates.push({
        url: catalogueSubtitle,
        language: "deu",
        format: inferFormatFromUrl(catalogueSubtitle),
      });
    }
  } catch {
    /* Catalogue lookup is an optional fallback; never block download completion. */
  }

  return candidates.slice(0, MAX_SUBTITLE_TRACKS);
}

/**
 * Download and convert optional subtitle tracks into the job staging directory.
 * Failures on individual tracks are logged as warnings and never fail the video download.
 */
export async function stageSubtitlesForDownload(
  downloadUrl: string,
  stagingDirectory: string,
  baseFilename: string,
  signal?: AbortSignal,
  prefetchedCatalogueSubtitleUrl?: string | null
): Promise<StagedSubtitleTrack[]> {
  signal?.throwIfAborted();
  const candidates = await resolveSubtitleCandidates(downloadUrl, prefetchedCatalogueSubtitleUrl);
  if (candidates.length === 0) return [];

  const staged: StagedSubtitleTrack[] = [];
  for (let idx = 0; idx < candidates.length; idx++) {
    const candidate = candidates[idx];
    if (signal?.aborted) break;
    try {
      const budget = new HttpRequestBudget(2, SUBTITLE_TIMEOUT_MS);
      const trackSignal = AbortSignal.any([
        ...(signal ? [signal] : []),
        AbortSignal.timeout(SUBTITLE_TIMEOUT_MS),
      ]);
      const response = await fetchWithRetry(
        candidate.url,
        {
          redirect: "error",
          headers: { Accept: "text/vtt,application/ttml+xml,application/xml,text/xml,*/*;q=0.1" },
          signal: trackSignal,
        },
        { requestBudget: budget, maxRetries: 0 }
      );
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        logger.warn("Subtitles", "Optional subtitle fetch returned non-OK status; skipping track", {
          status: response.status,
          language: candidate.language,
        });
        continue;
      }
      const bytes = await readBoundedProviderBytes(
        response,
        budget.deadlineAt,
        MAX_SUBTITLE_BYTES,
        trackSignal
      );
      const formatHint = candidate.format === "hls" ? undefined : candidate.format;
      const srt = convertSubtitleToSrt(bytes, formatHint);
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
