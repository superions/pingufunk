import { promises as fs } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostLookupImplementationForTests } from "@/lib/ip-safety";
import { logger } from "@/lib/logger";

vi.mock("@/matching/ruleset-generator", () => ({
  getGeneratedRulesets: vi.fn(async () => []),
  generateRulesetForShow: vi.fn(async () => null),
  getGeneratedRulesetByTvdbId: vi.fn(async () => null),
}));

import {
  clearRulesetsMemoryCache,
  ensureRulesetsLoaded,
  getAllTopics,
  getRulesetsForTopic,
  getRulesetsForTopicAndTvdbId,
} from "./rulesets";
import { filterMatches } from "./ruleset-eval";
import type { ApiResultItem, Filter } from "@/types";

describe("Rulesets loading and hourly refresh hygiene (P2.4)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-27T12:00:00Z"));
    clearRulesetsMemoryCache();
    delete process.env.RULESETS_URL;
  });

  afterEach(() => {
    setHostLookupImplementationForTests(null);
    clearRulesetsMemoryCache();
    delete process.env.RULESETS_URL;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("loads bundled data/rulesets.json once without logging fallback spam or re-reading after >1h when RULESETS_URL is unset", async () => {
    const readFileSpy = vi.spyOn(fs, "readFile");
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    await ensureRulesetsLoaded();
    expect(getAllTopics().length).toBeGreaterThan(0);
    expect(readFileSpy).toHaveBeenCalledTimes(1);
    expect(
      infoSpy.mock.calls.some((call) => String(call[1]).includes("Falling back to local file"))
    ).toBe(false);
    expect(
      warnSpy.mock.calls.some((call) => String(call[1]).includes("Falling back to local file"))
    ).toBe(false);

    // Advancing past the 1-hour refresh window must NOT re-read static bundled rulesets.json.
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    await ensureRulesetsLoaded();
    expect(readFileSpy).toHaveBeenCalledTimes(1);
  });

  it("falls back to bundled rulesets and logs a warning only when an explicit RULESETS_URL fails", async () => {
    vi.useRealTimers();
    process.env.RULESETS_URL = "https://rulesets.example.invalid/rulesets.json";
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () => new Response("not found", { status: 404 }))
    );
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    await ensureRulesetsLoaded();
    expect(getAllTopics().length).toBeGreaterThan(0);
    expect(
      warnSpy.mock.calls.some((call) => String(call[1]).includes("Falling back to local file"))
    ).toBe(true);
  });

  it("blocks private, metadata, and DNS-rebinding RULESETS_URL targets before fetch (R1.1)", async () => {
    vi.useRealTimers();
    const fetchSpy = vi.fn<typeof globalThis.fetch>(() => {
      throw new Error("Unsafe RULESETS_URL must never call fetch");
    });
    vi.stubGlobal("fetch", fetchSpy);
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    for (const unsafeUrl of [
      "http://10.0.0.5/rulesets.json",
      "http://169.254.169.254/latest/meta-data/",
      "http://192.168.1.50/rulesets.json",
    ]) {
      clearRulesetsMemoryCache();
      process.env.RULESETS_URL = unsafeUrl;
      await ensureRulesetsLoaded();
      expect(getAllTopics().length).toBeGreaterThan(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    }

    clearRulesetsMemoryCache();
    process.env.RULESETS_URL = "https://rebind-rulesets.example/rulesets.json";
    setHostLookupImplementationForTests(async () => [{ address: "127.0.0.1", family: 4 }]);
    await ensureRulesetsLoaded();
    expect(getAllTopics().length).toBeGreaterThan(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("normalizes all 110 bundled rulesets to canonical media_tvdbId, LowerThan -> LessThan, and normalized topic lookups (R3.1a)", async () => {
    vi.useRealTimers();
    await ensureRulesetsLoaded();

    const allTopics = getAllTopics();
    expect(allTopics.length).toBeGreaterThanOrEqual(50);

    // Every bundled ruleset with a TVDB ID must expose that canonical TVDB ID on mediaId.
    for (const topic of allTopics) {
      for (const rule of getRulesetsForTopic(topic)) {
        if (rule.media?.media_tvdbId !== null) {
          expect(rule.mediaId, `ruleset ${rule.id} (${rule.topic})`).toBe(rule.media.media_tvdbId);
        }
      }
    }

    // Real bundled fixture: Feuer & Flamme (seed mediaId: 2, canonical media_tvdbId: 329324)
    // Case/whitespace-insensitive normalized topic lookup must match cleanly.
    const feuer = getRulesetsForTopicAndTvdbId("  feuer & flamme ", 329324);
    expect(feuer.length).toBeGreaterThanOrEqual(1);
    expect(feuer[0].mediaId).toBe(329324);

    // Real bundled fixture: Doctor Who (id: 140, media_tvdbId: 76107, legacy "LowerThan" filter)
    const doctorWho = getRulesetsForTopicAndTvdbId("doctor who", 76107).find((r) => r.id === 140);
    expect(doctorWho).toBeDefined();
    expect(doctorWho?.mediaId).toBe(76107);
    const doctorFilters = JSON.parse(doctorWho!.filters) as Filter[];
    expect(doctorFilters.some((f) => (f.type as string) === "LowerThan")).toBe(false);
    expect(doctorFilters.some((f) => f.type === "LessThan" && String(f.value) === "30")).toBe(true);

    const baseItem: ApiResultItem = {
      channel: "ARD",
      topic: "Doctor Who",
      title: "Doctor Who (S01/E01)",
      description: "",
      filmlisteTimestamp: 1_700_000_000,
      duration: 1500, // 25 min -> passes >15 and <30
      size: 500_000_000,
      url_website: "https://www.ardmediathek.de/video/1",
      url_video: "https://cdn.example/video.mp4",
      url_video_hd: "",
      url_video_low: "",
    };
    expect(doctorFilters.every((f) => filterMatches(baseItem, f))).toBe(true);
    expect(doctorFilters.every((f) => filterMatches({ ...baseItem, duration: 2100 }, f))).toBe(
      false
    );
  });
});
