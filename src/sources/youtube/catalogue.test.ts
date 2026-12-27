import { beforeEach, describe, expect, it, vi } from "vitest";
import { YoutubeCatalogueDataError, type YoutubeInput } from "@/lib/youtube-catalogue";

const { readYoutubeMetadataMock } = vi.hoisted(() => ({
  readYoutubeMetadataMock: vi.fn(),
}));

vi.mock("./metadata", () => ({
  readYoutubeMetadata: readYoutubeMetadataMock,
}));

import { readYoutubeCataloguePage } from "./catalogue";

const CHANNEL_INPUT: YoutubeInput = {
  kind: "channel",
  id: "UC1234567890123456789012",
  url: "https://www.youtube.com/channel/UC1234567890123456789012",
};

function makePlaceholderRow(id: string) {
  return {
    id,
    _type: "url",
    ie_key: "Youtube",
    title: null,
    channel_id: null,
    duration: null,
    availability: null,
  };
}

describe("readYoutubeCataloguePage (P3.6)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("repairs flat placeholder rows with bounded metadata fields, deduplicates known IDs, and leaves regular rows intact", async () => {
    const id = "dQw4w9WgXcQ";
    readYoutubeMetadataMock
      .mockResolvedValueOnce({
        entries: [
          { id: "normal12345", title: "Normal Video", duration: 600 },
          makePlaceholderRow(id),
          makePlaceholderRow(id),
        ],
      })
      .mockResolvedValueOnce({
        id,
        channel_id: "UC1234567890123456789012",
        title: "Repaired Video",
        description: "x".repeat(9000), // exceeds 8000-char limit -> stripped to undefined
        availability: "private",
        duration: 420,
        upload_date: "20261227",
        formats: [{ url: "https://volatile.example/secret-format" }],
      });

    const checks = { count: 0, known: new Map<string, unknown>() };
    const result = (await readYoutubeCataloguePage(
      CHANNEL_INPUT,
      0,
      new AbortController().signal,
      checks
    )) as { entries: Array<Record<string, unknown>> };

    expect(checks.count).toBe(1);
    expect(readYoutubeMetadataMock).toHaveBeenCalledTimes(2);
    expect(result.entries[0]).toEqual({ id: "normal12345", title: "Normal Video", duration: 600 });
    expect(result.entries[1]).toEqual({
      id,
      channel_id: "UC1234567890123456789012",
      title: "Repaired Video",
      description: undefined,
      availability: "private",
      duration: 420,
      upload_date: "20261227",
    });
    expect(result.entries[2]).toEqual(result.entries[1]);
    expect("formats" in result.entries[1]!).toBe(false);
  });

  it("enforces the 10-probe detail_limit, rejects mismatched probe IDs, and passes through >100 entry pages", async () => {
    // 1. >100 entries passed through unchanged without probing
    const oversized = { entries: Array.from({ length: 101 }, (_, i) => ({ id: `vid${i}` })) };
    readYoutubeMetadataMock.mockResolvedValueOnce(oversized);
    const passThrough = await readYoutubeCataloguePage(
      CHANNEL_INPUT,
      0,
      new AbortController().signal,
      { count: 0, known: new Map() }
    );
    expect(passThrough).toBe(oversized);

    // 2. Exhausted detail_limit (count >= 10) throws YoutubeCatalogueDataError("detail_limit")
    readYoutubeMetadataMock.mockResolvedValueOnce({
      entries: [makePlaceholderRow("AbCdEfGhIjK")],
    });
    await expect(
      readYoutubeCataloguePage(CHANNEL_INPUT, 0, new AbortController().signal, {
        count: 10,
        known: new Map(),
      })
    ).rejects.toThrow(YoutubeCatalogueDataError);

    // 3. Probe returning wrong video ID throws YoutubeCatalogueDataError("invalid_row")
    readYoutubeMetadataMock
      .mockResolvedValueOnce({ entries: [makePlaceholderRow("AbCdEfGhIjK")] })
      .mockResolvedValueOnce({ id: "DifferentId", title: "Spoofed" });
    await expect(
      readYoutubeCataloguePage(CHANNEL_INPUT, 0, new AbortController().signal, {
        count: 0,
        known: new Map(),
      })
    ).rejects.toThrow(YoutubeCatalogueDataError);

    // 4. Aborted signal stops entry iteration immediately
    const abortCtrl = new AbortController();
    abortCtrl.abort(new Error("aborted"));
    readYoutubeMetadataMock.mockResolvedValueOnce({ entries: [{ id: "normal12345" }] });
    await expect(
      readYoutubeCataloguePage(CHANNEL_INPUT, 0, abortCtrl.signal, {
        count: 0,
        known: new Map(),
      })
    ).rejects.toThrow("aborted");
  });
});
