import { readYoutubeMetadata } from "./metadata";
import { logger } from "@/lib/logger";
import {
  youtubeInput,
  youtubeVideoId,
  YoutubeCatalogueDataError,
  type YoutubeInput,
} from "@/lib/youtube-catalogue";

const MAX_PRIVATE_DETAIL_PROBES = 10;

export interface YoutubeCatalogueChecks {
  count: number;
  known: Map<string, unknown>;
  skippedUnverified?: number;
}

/**
 * Flat extraction can omit all private-video fields. Confirm up to 10 unique placeholders with
 * separate metadata-only lookups; any additional (>10) private/unavailable placeholders are
 * isolated as `unavailable` instead of aborting the entire playlist scan. Malformed available
 * rows or spoofed probe IDs still fail closed.
 */
export async function readYoutubeCataloguePage(
  input: YoutubeInput,
  offset: number,
  signal: AbortSignal,
  checks: YoutubeCatalogueChecks,
  maxEntries?: number
): Promise<unknown> {
  const raw = await readYoutubeMetadata(
    input,
    offset,
    signal,
    input.kind === "movie",
    false,
    maxEntries !== undefined ? { maxEntries } : undefined
  );
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as { entries?: unknown }).entries))
    return raw;
  const entries = (raw as { entries: unknown[] }).entries;
  if (entries.length > 100) return raw;
  const repaired: unknown[] = [];
  for (const value of entries) {
    signal.throwIfAborted();
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const row = value as Record<string, unknown>;
      if (
        youtubeVideoId.safeParse(row.id).success &&
        row._type === "url" &&
        row.ie_key === "Youtube" &&
        row.title === null &&
        row.channel_id == null &&
        row.duration === null &&
        row.availability === null
      ) {
        const id = row.id as string;
        if (!checks.known.has(id)) {
          if (checks.count >= MAX_PRIVATE_DETAIL_PROBES) {
            // Isolate excess private/deleted placeholders without aborting the playlist scan.
            checks.skippedUnverified = (checks.skippedUnverified ?? 0) + 1;
            if (checks.skippedUnverified === 1) {
              logger.info(
                "YouTube",
                "Playlist contains >10 private/unavailable placeholders; isolating remaining entries as unavailable"
              );
            }
            checks.known.set(id, { id, availability: "unavailable" });
          } else {
            checks.count++;
            const checked = await readYoutubeMetadata(youtubeInput(id), 0, signal, true);
            if (!checked || typeof checked !== "object" || (checked as { id?: unknown }).id !== id)
              throw new YoutubeCatalogueDataError("invalid_row");
            const facts = checked as Record<string, unknown>;
            const text = (key: string, limit: number) =>
              typeof facts[key] === "string" && (facts[key] as string).length <= limit
                ? facts[key]
                : undefined;
            // No volatile format URLs or unbounded descriptions survive the private probe.
            checks.known.set(id, {
              id,
              channel_id: text("channel_id", 24),
              title: text("title", 500),
              description: text("description", 8000),
              availability: text("availability", 35),
              duration: typeof facts.duration === "number" ? facts.duration : undefined,
              upload_date: text("upload_date", 8),
            });
          }
        }
        repaired.push(checks.known.get(id));
        continue;
      }
    }
    repaired.push(value);
  }
  return { ...raw, entries: repaired };
}
