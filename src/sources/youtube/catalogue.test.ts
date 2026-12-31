import { beforeEach, describe, expect, it, vi } from "vitest";
import { YoutubeCatalogueDataError, type YoutubeInput } from "@/lib/youtube-catalogue";

const { readYoutubeMetadataMock } = vi.hoisted(() => ({
  readYoutubeMetadataMock: vi.fn(),
}));

vi.mock("./metadata", () => ({
  readYoutubeMetadata: readYoutubeMetadataMock,
}));

import { readYoutubeCataloguePage, type YoutubeCatalogueChecks } from "./catalogue";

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

    const checks: YoutubeCatalogueChecks = { count: 0, known: new Map<string, unknown>() };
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

  it("isolates >10 private placeholders without aborting scan, rejects mismatched probe IDs, and passes through >100 entry pages (R5.2)", async () => {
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

    // 2. >10 private placeholders: first 10 probed, excess isolated as unavailable without aborting
    readYoutubeMetadataMock.mockClear();
    const placeholders = Array.from({ length: 12 }, (_, idx) =>
      makePlaceholderRow(`PrivVid00${String(idx).padStart(2, "0")}`)
    );
    const normalRow = {
      id: "GoodVid0001",
      channel_id: CHANNEL_INPUT.id,
      title: "Public Episode",
      duration: 900,
    };
    readYoutubeMetadataMock.mockResolvedValueOnce({
      entries: [...placeholders, normalRow],
    });
    for (let i = 0; i < 10; i++) {
      readYoutubeMetadataMock.mockResolvedValueOnce({
        id: `PrivVid00${String(i).padStart(2, "0")}`,
        availability: "private",
      });
    }
    const checks: YoutubeCatalogueChecks = { count: 0, known: new Map<string, unknown>() };
    const isolated = (await readYoutubeCataloguePage(
      CHANNEL_INPUT,
      0,
      new AbortController().signal,
      checks,
      2500
    )) as { entries: Array<Record<string, unknown>> };
    expect(checks.count).toBe(10);
    expect(checks.skippedUnverified).toBe(2);
    expect(readYoutubeMetadataMock).toHaveBeenCalledTimes(11);
    expect(readYoutubeMetadataMock.mock.calls[0]?.[5]).toEqual({ maxEntries: 2500 });
    expect(isolated.entries).toHaveLength(13);
    expect(isolated.entries[10]).toEqual({ id: "PrivVid0010", availability: "unavailable" });
    expect(isolated.entries[11]).toEqual({ id: "PrivVid0011", availability: "unavailable" });
    expect(isolated.entries[12]).toEqual(normalRow);

    // 3. Probe returning wrong video ID still throws YoutubeCatalogueDataError("invalid_row")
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
