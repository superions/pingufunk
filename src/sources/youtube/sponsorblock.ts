import { createHash } from "node:crypto";
import { z } from "zod";
import { fetchWithRetry } from "@/lib/fetch-retry";
import { describeError, logger } from "@/lib/logger";
import type { MediaChapterMarker } from "@/types/provider";

export type SponsorBlockMode = "off" | "chapters" | "remove";

export interface SponsorBlockSegment {
  startSeconds: number;
  endSeconds: number;
  category: string;
}

export interface MediaTimeRange {
  startSeconds: number;
  endSeconds: number;
}

const SPONSORBLOCK_API_BASE = "https://sponsor.ajay.app/api/skipSegments";
const SPONSORBLOCK_TIMEOUT_MS = 4_000;
const SPONSORBLOCK_MAX_BYTES = 128 * 1024;
const DEFAULT_CATEGORIES = ["sponsor", "selfpromo", "intro", "outro"] as const;

const CATEGORY_LABELS: Record<string, string> = {
  sponsor: "Sponsor",
  selfpromo: "Eigenwerbung",
  intro: "Intro",
  outro: "Outro",
  interaction: "Interaktion",
};

const rawSegmentSchema = z.object({
  category: z.string().min(1).max(40),
  actionType: z.string().max(40).optional(),
  segment: z.tuple([z.number().finite().nonnegative(), z.number().finite().positive()]),
});

const rawVideoEntrySchema = z.object({
  videoID: z.string().min(1).max(32),
  segments: z.array(rawSegmentSchema).max(200),
});

const rawResponseSchema = z.array(rawVideoEntrySchema).max(200);

/**
 * Fetch optional SponsorBlock skip segments using the privacy-preserving 4-hex-char SHA-256
 * hash prefix endpoint. Strictly best-effort: network errors, 404s, or malformed replies return
 * `[]` and never fail a YouTube download.
 */
export async function fetchSponsorBlockSegments(
  videoId: string,
  signal?: AbortSignal
): Promise<SponsorBlockSegment[]> {
  if (signal?.aborted) return [];
  const prefix = createHash("sha256").update(videoId).digest("hex").slice(0, 4);
  const categories = encodeURIComponent(JSON.stringify(DEFAULT_CATEGORIES));
  const url = `${SPONSORBLOCK_API_BASE}/${prefix}?categories=${categories}`;

  try {
    const response = await fetchWithRetry(
      url,
      {
        headers: { Accept: "application/json" },
        signal,
      },
      {
        timeoutMs: SPONSORBLOCK_TIMEOUT_MS,
        maxRetries: 0,
        networkPolicy: "public",
      }
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return [];
    }
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > SPONSORBLOCK_MAX_BYTES) return [];
    const parsed = rawResponseSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return [];

    const match = parsed.data.find((entry) => entry.videoID === videoId);
    if (!match) return [];

    return match.segments
      .filter(
        (seg) =>
          (!seg.actionType || seg.actionType === "skip") && seg.segment[1] - seg.segment[0] >= 0.5
      )
      .map((seg) => ({
        startSeconds: seg.segment[0],
        endSeconds: seg.segment[1],
        category: seg.category,
      }))
      .sort((a, b) => a.startSeconds - b.startSeconds || a.endSeconds - b.endSeconds);
  } catch (error) {
    if (!signal?.aborted) {
      logger.debug(
        "YouTube",
        "Optional SponsorBlock lookup skipped after error",
        describeError(error)
      );
    }
    return [];
  }
}

/** Convert SponsorBlock skip segments into container chapter markers. */
export function sponsorBlockSegmentsToChapters(
  segments: readonly SponsorBlockSegment[]
): MediaChapterMarker[] {
  return segments
    .filter((seg) => seg.endSeconds > seg.startSeconds)
    .map((seg) => ({
      startMs: Math.round(seg.startSeconds * 1000),
      endMs: Math.round(seg.endSeconds * 1000),
      title: `[SponsorBlock] ${CATEGORY_LABELS[seg.category] ?? seg.category}`,
    }));
}

/**
 * Compute complement kept intervals across `[0, durationSeconds]` after removing SponsorBlock
 * segments. Fails closed (returns `[]` = keep unedited file) if segments cover >= 90% of video.
 */
export function computeKeepRangesFromSponsorSegments(
  durationSeconds: number,
  segments: readonly SponsorBlockSegment[]
): MediaTimeRange[] {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 1 || segments.length === 0) {
    return [];
  }

  const clamped = segments
    .map((seg) => ({
      start: Math.max(0, Math.min(durationSeconds, seg.startSeconds)),
      end: Math.max(0, Math.min(durationSeconds, seg.endSeconds)),
    }))
    .filter((seg) => seg.end - seg.start >= 0.5)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (clamped.length === 0) return [];

  const merged: Array<{ start: number; end: number }> = [];
  for (const seg of clamped) {
    const prev = merged.at(-1);
    if (prev && seg.start <= prev.end + 0.25) {
      prev.end = Math.max(prev.end, seg.end);
    } else {
      merged.push({ ...seg });
    }
  }

  const kept: MediaTimeRange[] = [];
  let cursor = 0;
  for (const skip of merged) {
    if (skip.start - cursor >= 0.5) {
      kept.push({ startSeconds: cursor, endSeconds: skip.start });
    }
    cursor = Math.max(cursor, skip.end);
  }
  if (durationSeconds - cursor >= 0.5) {
    kept.push({ startSeconds: cursor, endSeconds: durationSeconds });
  }

  const keptDuration = kept.reduce(
    (acc, range) => acc + (range.endSeconds - range.startSeconds),
    0
  );
  // Safety guard: never allow malformed/abusive SponsorBlock submissions to erase >= 90% of the video.
  if (kept.length === 0 || keptDuration < durationSeconds * 0.1) {
    return [];
  }
  return kept;
}
