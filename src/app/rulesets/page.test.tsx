import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { apiFetchMock, writesEnabledState } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
  writesEnabledState: { current: true },
}));

vi.mock("@/lib/api-client", () => ({
  apiFetch: apiFetchMock,
}));

vi.mock("@/contexts/live-events-context", () => ({
  useWritesEnabled: () => writesEnabledState.current,
}));

import RulesetsPage from "./page";
import type { RulesetRecord } from "./ruleset-types";

const USER_RULESET: RulesetRecord = {
  id: "rs-custom-1",
  topic: "Sendung mit der Maus",
  tvdbId: 79349,
  showName: "Die Sendung mit der Maus",
  germanName: "Maus",
  priority: 5,
  matchingStrategy: "SeasonAndEpisodeNumber",
  filters: "[]",
  seasonRegex: "S(\\d+)",
  episodeRegex: "E(\\d+)",
  seasonOffset: 0,
  episodeOffset: 0,
  staticSeason: null,
  seasonMapJson: "{}",
  extractField: "title",
  titleRegexRules: "[]",
  createdAt: "2026-01-01T10:00:00.000Z",
  updatedAt: "2026-02-01T10:00:00.000Z",
  source: "user",
  readOnly: false,
};

const BUNDLED_RULESET: RulesetRecord = {
  id: "bundled:42",
  topic: "Tatort ARD",
  tvdbId: 83214,
  showName: "Tatort",
  germanName: null,
  priority: 0,
  matchingStrategy: "ItemTitleIncludes",
  filters: '[{"attribute":"duration","type":"GreaterThan","value":"60"}]',
  seasonRegex: "",
  episodeRegex: "",
  seasonOffset: 0,
  episodeOffset: 0,
  staticSeason: null,
  seasonMapJson: "{}",
  extractField: "title",
  titleRegexRules: "[]",
  createdAt: null,
  updatedAt: null,
  source: "bundled",
  readOnly: true,
};

describe("RulesetsPage (R6.4)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    writesEnabledState.current = true;
    window.history.replaceState(null, "", "/rulesets");
  });

  afterEach(() => {
    cleanup();
  });

  it("loads custom and bundled rulesets via ?includeBundled=1, filters by tvdbId, and clones a bundled ruleset without id", async () => {
    const user = userEvent.setup();
    apiFetchMock.mockResolvedValueOnce([USER_RULESET, BUNDLED_RULESET]);

    render(<RulesetsPage />);

    expect(await screen.findByText("Die Sendung mit der Maus")).toBeTruthy();
    expect(apiFetchMock).toHaveBeenCalledWith("/api/rulesets?includeBundled=1");

    // Search custom rulesets by TVDB ID
    fireEvent.change(screen.getByLabelText("Eigene Rulesets durchsuchen"), {
      target: { value: "99999" },
    });
    expect(screen.getByText(/Keine passenden Rulesets gefunden/i)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Eigene Rulesets durchsuchen"), {
      target: { value: "79349" },
    });
    expect(screen.getByText("Die Sendung mit der Maus")).toBeTruthy();

    // Switch to bundled rulesets tab and clone one into editor
    await user.click(screen.getByRole("button", { name: /Gebündelte Rulesets/i }));
    expect(await screen.findByText("Tatort ARD")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: /Als eigenes Ruleset übernehmen/i }));
    expect(await screen.findByText("Ruleset-Vorlage übernehmen")).toBeTruthy();
    expect((screen.getByLabelText("Mediathek-Topic") as HTMLInputElement).value).toBe("Tatort ARD");

    // Save cloned ruleset -> POST /api/rulesets WITHOUT bundled id!
    apiFetchMock.mockResolvedValueOnce({ ...BUNDLED_RULESET, id: "rs-new-1", source: "user" });
    apiFetchMock.mockResolvedValueOnce([USER_RULESET, BUNDLED_RULESET]);
    await user.click(screen.getByRole("button", { name: "Speichern" }));

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/rulesets",
        expect.objectContaining({
          method: "POST",
          body: expect.not.objectContaining({ id: expect.anything() }),
        })
      )
    );
  });

  it("locks write actions when writesEnabled=false while keeping bundled dry-run active", async () => {
    const user = userEvent.setup();
    writesEnabledState.current = false;
    apiFetchMock.mockResolvedValueOnce([USER_RULESET, BUNDLED_RULESET]);

    render(<RulesetsPage />);
    expect(await screen.findByText("Die Sendung mit der Maus")).toBeTruthy();

    expect(
      (screen.getByRole("button", { name: /Neues Ruleset/i }) as HTMLButtonElement).disabled
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: /JSON importieren/i }) as HTMLButtonElement).disabled
    ).toBe(true);
    expect(
      (
        screen.getByRole("button", {
          name: /Ruleset Sendung mit der Maus löschen/i,
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true);

    // Switch to bundled tab: Clone is disabled, Testen (Dry-Run) remains enabled!
    await user.click(screen.getByRole("button", { name: /Gebündelte Rulesets/i }));
    const cloneBtn = (await screen.findByRole("button", {
      name: /Als eigenes Ruleset übernehmen/i,
    })) as HTMLButtonElement;
    const testBtn = screen.getByRole("button", { name: /^Testen$/i }) as HTMLButtonElement;

    expect(cloneBtn.disabled).toBe(true);
    expect(testBtn.disabled).toBe(false);

    apiFetchMock.mockResolvedValueOnce({
      topic: "Tatort ARD",
      totalEvaluated: 1,
      matchedCount: 1,
      rejectedCount: 0,
      candidates: [],
    });
    await user.click(testBtn);
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/rulesets/test",
        expect.objectContaining({
          method: "POST",
          body: expect.objectContaining({ topic: "Tatort ARD", tvdbId: 83214 }),
        })
      )
    );
  });
});
