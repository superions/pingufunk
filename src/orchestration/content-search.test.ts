import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { DEFAULT_LANGUAGE_POLICY } from "@/lib/language-policy";
import type { ApiResultItem } from "@/types";
import type { ContentSearchWindow } from "./content-search";

const mocks = vi.hoisted(() => ({
  mediathekSearchWindow: vi.fn(),
  youtubeSearchWindow: vi.fn(),
}));

vi.mock("@/lib/settings", () => ({
  getSetting: vi.fn(async () => null),
  getCredentialSetting: vi.fn(async () => null),
  getConfiguredLanguagePolicy: vi.fn(async () => DEFAULT_LANGUAGE_POLICY),
}));

vi.mock("@/orchestration/mediathek-search", () => ({
  mediathekSearchAdapter: {
    cacheSettingKeys: [],
    providerIds: ["mediathekview"],
    rssWindowAttempts: 6,
    providerForItem: () => "mediathekview",
    searchWindow: mocks.mediathekSearchWindow,
  },
}));

vi.mock("@/orchestration/youtube/search", () => ({
  youtubeSearchAdapter: {
    cacheSettingKeys: [],
    providerIds: ["youtube"],
    rssWindowAttempts: 1,
    providerForItem: () => "youtube",
    searchWindow: mocks.youtubeSearchWindow,
  },
  youtubeSearchContext: vi.fn(async () => "yt-ctx"),
}));

import { queryContent } from "./content-search";

function makeItem(title: string): ApiResultItem {
  return {
    channel: "ARD",
    topic: "Tatort",
    title,
    description: "",
    filmlisteTimestamp: 1_700_000_000,
    duration: 5400,
    size: 1_500_000_000,
    url_website: "https://example.invalid/tatort",
    url_video: "https://cdn.example.invalid/tatort.mp4",
    url_video_hd: "",
    url_video_low: "",
    audioLanguage: "deu",
  };
}

describe("queryContent budget-aware in-flight coalescing (R3.3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.youtubeSearchWindow.mockResolvedValue({
      items: [],
      coverage: { complete: true, candidateWindowLimited: false, sources: [] },
    } satisfies ContentSearchWindow);
  });

  it("coalesces simultaneous identical requests carrying independent HttpRequestBudgets and isolates caller deadlines", async () => {
    let resolveSlowSearch!: (value: ContentSearchWindow) => void;
    mocks.mediathekSearchWindow.mockImplementation(
      () =>
        new Promise<ContentSearchWindow>((resolve) => {
          resolveSlowSearch = resolve;
        })
    );

    const query = [{ fields: ["topic", "title"], query: "Tatort" }];
    const budgetA = new HttpRequestBudget(20, 15_000);
    const budgetB = new HttpRequestBudget(20, 15_000);
    const shortBudgetC = new HttpRequestBudget(10, 40);

    const reqA = queryContent(query, 500, { requestBudget: budgetA, deferLanguageSelection: true });
    const reqB = queryContent(query, 500, { requestBudget: budgetB, deferLanguageSelection: true });
    const reqC = queryContent(query, 500, {
      requestBudget: shortBudgetC,
      deferLanguageSelection: true,
    });

    // Wait for caller C's 40ms deadline to expire before the shared search resolves.
    const resultC = await reqC;
    expect(resultC).toBeNull();
    // Only ONE underlying provider search was launched for all three concurrent callers.
    expect(mocks.mediathekSearchWindow).toHaveBeenCalledTimes(1);

    resolveSlowSearch({
      items: [makeItem("Murot und das Gespenst")],
      coverage: {
        complete: true,
        baseComplete: true,
        candidateWindowLimited: false,
        sources: [{ providerId: "mediathekview", state: "complete", candidateCount: 1 }],
      },
    });

    const [resultA, resultB] = await Promise.all([reqA, reqB]);
    expect(resultA).toHaveLength(1);
    expect(resultB).toHaveLength(1);
    expect(resultA).not.toBe(resultB); // shallow copy isolates caller mutations
    expect(mocks.mediathekSearchWindow).toHaveBeenCalledTimes(1);
  });

  it("does not let a nearly-exhausted sub-budget seed a shared search that would poison a healthy caller", async () => {
    mocks.mediathekSearchWindow.mockResolvedValue({
      items: [makeItem("Folge 1")],
      coverage: {
        complete: true,
        baseComplete: true,
        candidateWindowLimited: false,
        sources: [{ providerId: "mediathekview", state: "complete", candidateCount: 1 }],
      },
    } satisfies ContentSearchWindow);

    const query = [{ fields: ["topic"], query: "Tagesschau" }];
    // Exhausted budget fails closed immediately without invoking provider search.
    const expired = await queryContent(query, 100, {
      deadlineAt: Date.now() - 10,
    });
    expect(expired).toBeNull();
    expect(mocks.mediathekSearchWindow).not.toHaveBeenCalled();

    // Tight 1-attempt sub-budget runs uncoalesced so it cannot poison a concurrent healthy caller.
    const [tight, healthy] = await Promise.all([
      queryContent(query, 100, { requestBudget: new HttpRequestBudget(1, 500) }),
      queryContent(query, 100, { requestBudget: new HttpRequestBudget(16, 10_000) }),
    ]);
    expect(tight).toHaveLength(1);
    expect(healthy).toHaveLength(1);
    expect(mocks.mediathekSearchWindow).toHaveBeenCalledTimes(2);
  });
});
