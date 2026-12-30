import { promises as fs } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostLookupImplementationForTests } from "@/lib/ip-safety";
import { logger } from "@/lib/logger";

vi.mock("@/matching/ruleset-generator", () => ({
  getGeneratedRulesets: vi.fn(async () => []),
  generateRulesetForShow: vi.fn(async () => null),
  getGeneratedRulesetByTvdbId: vi.fn(async () => null),
}));

import { clearRulesetsMemoryCache, ensureRulesetsLoaded, getAllTopics } from "./rulesets";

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
});
