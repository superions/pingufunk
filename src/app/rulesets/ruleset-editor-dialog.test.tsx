import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { RulesetDraft } from "@/lib/ruleset-draft";

const { apiFetchMock } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
}));

vi.mock("@/lib/api-client", () => ({
  apiFetch: apiFetchMock,
}));

import { RulesetEditorDialog } from "./ruleset-editor-dialog";

const SAMPLE_DRAFT: RulesetDraft = {
  topic: "Die Sendung mit der Maus",
  tvdbId: 79349,
  showName: "Die Sendung mit der Maus",
  channel: "ARD",
  filters: [{ attribute: "channel", type: "ExactMatch", value: "ARD" }],
  seasonRegex: "S(\\d+)",
  episodeRegex: "E(\\d+)",
  filtersJson: '[{"attribute":"channel","type":"ExactMatch","value":"ARD"}]',
};

describe("RulesetEditorDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("pre-fills fields from RulesetDraft without triggering any auto-save on open", () => {
    const onClose = vi.fn();
    const onSaved = vi.fn(async () => {});

    render(
      <RulesetEditorDialog
        open
        initial={null}
        draft={SAMPLE_DRAFT}
        onClose={onClose}
        onSaved={onSaved}
      />
    );

    expect((screen.getByLabelText("Mediathek-Topic") as HTMLInputElement).value).toBe(
      "Die Sendung mit der Maus"
    );
    expect((screen.getByLabelText("TVDB-ID") as HTMLInputElement).value).toBe("79349");
    expect((screen.getByLabelText("Show-Name") as HTMLInputElement).value).toBe(
      "Die Sendung mit der Maus"
    );
    expect(
      (screen.getByLabelText("seasonRegex (Capture-Gruppe 1)") as HTMLInputElement).value
    ).toBe("S(\\d+)");
    expect(apiFetchMock).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("builds filters and title rules purely via visual builder, runs dry-run with tvdbId and advanced fields, and renders resolved target episodes", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onSaved = vi.fn(async () => {});

    render(
      <RulesetEditorDialog
        open
        initial={null}
        draft={SAMPLE_DRAFT}
        onClose={onClose}
        onSaved={onSaved}
      />
    );

    // Add a negative filter with case-insensitive flag via visual builder
    await user.click(screen.getByRole("button", { name: /Filter hinzufügen/i }));
    fireEvent.change(screen.getByLabelText("Filter 2 Attribut"), { target: { value: "title" } });
    fireEvent.change(screen.getByLabelText("Filter 2 Operator"), {
      target: { value: "NotContains" },
    });
    fireEvent.change(screen.getByLabelText("Filter 2 Wert"), { target: { value: "Trailer" } });
    await user.click(screen.getByLabelText("Filter 2 Groß-/Kleinschreibung ignorieren"));

    // Add a replace title rule via visual builder
    await user.click(screen.getByRole("button", { name: /Titel-Regel hinzufügen/i }));
    fireEvent.change(screen.getByLabelText("Titel-Regel 1 Typ"), { target: { value: "replace" } });
    fireEvent.change(screen.getByLabelText("Titel-Regel 1 Regex-Muster"), {
      target: { value: "^Maus:\\s*" },
    });
    fireEvent.change(screen.getByLabelText("Titel-Regel 1 Ersatztext"), { target: { value: "" } });

    // Set advanced fields
    fireEvent.change(screen.getByLabelText(/Priorität/i), { target: { value: "10" } });
    fireEvent.change(screen.getByLabelText("Staffel-Offset"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("Episoden-Offset"), { target: { value: "-2" } });
    fireEvent.change(screen.getByLabelText(/Feste Staffel/i), { target: { value: "5" } });
    fireEvent.change(screen.getByLabelText(/Staffel-Zuordnung/i), {
      target: { value: '{"2024": 1}' },
    });
    fireEvent.change(screen.getByLabelText("Extraktionsfeld"), {
      target: { value: "description" },
    });

    apiFetchMock.mockResolvedValueOnce({
      topic: "Die Sendung mit der Maus",
      totalEvaluated: 2,
      matchedCount: 1,
      rejectedCount: 1,
      seriesResolved: true,
      seriesName: "Die Sendung mit der Maus",
      candidates: [
        {
          channel: "ARD",
          title: "Die Sendung vom Sonntag",
          matched: true,
          season: 5,
          episode: 3,
          absoluteEpisode: null,
          extractedAirDate: null,
          extractedTitle: null,
          rejectionReason: null,
          resolvedEpisode: {
            seasonNumber: 5,
            episodeNumber: 3,
            name: "Sachgeschichte Glasbläserei",
            aired: "2024-03-10",
            runtimeMinutes: 30,
          },
          runtimeRejected: false,
        },
        {
          channel: "ARD",
          title: "Kurzclip",
          matched: false,
          season: 5,
          episode: 4,
          absoluteEpisode: null,
          extractedAirDate: null,
          extractedTitle: null,
          rejectionReason: "Laufzeit-Guard abgewiesen (erwartet ~30 min, Katalog 3 min).",
          resolvedEpisode: {
            seasonNumber: 5,
            episodeNumber: 4,
            name: "Folge 4",
            aired: "2024-03-17",
            runtimeMinutes: 30,
          },
          runtimeRejected: true,
        },
      ],
    });

    await user.click(screen.getByRole("button", { name: "Gegen Katalog testen" }));

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/rulesets/test",
        expect.objectContaining({
          method: "POST",
          body: expect.objectContaining({
            topic: "Die Sendung mit der Maus",
            tvdbId: 79349,
            priority: 10,
            seasonOffset: 1,
            episodeOffset: -2,
            staticSeason: 5,
            seasonMap: { "2024": 1 },
            extractField: "description",
            filters: [
              { attribute: "channel", type: "ExactMatch", value: "ARD" },
              { attribute: "title", type: "NotContains", value: "Trailer", caseInsensitive: true },
            ],
            titleRegexRules: [
              { type: "replace", field: "title", pattern: "^Maus:\\s*", replacement: "" },
            ],
          }),
        })
      )
    );

    expect(await screen.findByText(/Sachgeschichte Glasbläserei/)).toBeTruthy();
    expect(screen.getByText("Laufzeit-Guard")).toBeTruthy();
  });

  it("surfaces error feedback in JSON expert mode and saves cleanly when valid", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onSaved = vi.fn(async () => {});

    render(
      <RulesetEditorDialog
        open
        initial={null}
        draft={SAMPLE_DRAFT}
        onClose={onClose}
        onSaved={onSaved}
      />
    );

    await user.click(screen.getByRole("button", { name: "JSON-Expertenmodus" }));
    const filtersBox = screen.getByLabelText("Filter (JSON-Array)");
    fireEvent.change(filtersBox, { target: { value: "{not-an-array" } });
    await user.click(screen.getByRole("button", { name: "Gegen Katalog testen" }));
    expect((await screen.findByRole("alert")).textContent).toContain("ungültiges JSON");
    expect(apiFetchMock).not.toHaveBeenCalled();

    fireEvent.change(filtersBox, { target: { value: "[]" } });
    fireEvent.change(screen.getByLabelText("episodeRegex (Capture-Gruppe 1)"), {
      target: { value: "(a+)+$" },
    });
    apiFetchMock.mockRejectedValueOnce(new Error("Unsafe regular expression rejected (ReDoS)"));
    await user.click(screen.getByRole("button", { name: "Gegen Katalog testen" }));
    expect((await screen.findByRole("alert")).textContent).toContain("ReDoS");

    fireEvent.change(screen.getByLabelText("episodeRegex (Capture-Gruppe 1)"), {
      target: { value: "E(\\d+)" },
    });
    apiFetchMock.mockResolvedValueOnce({ success: true });
    await user.click(screen.getByRole("button", { name: "Speichern" }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(apiFetchMock).toHaveBeenLastCalledWith(
      "/api/rulesets",
      expect.objectContaining({
        method: "POST",
        body: expect.objectContaining({
          topic: "Die Sendung mit der Maus",
          tvdbId: 79349,
          episodeRegex: "E(\\d+)",
        }),
      })
    );
  });

  it("populates strategy, regex, and preview via auto-suggest and allows dry-run/suggest even when writesEnabled=false", async () => {
    const user = userEvent.setup();
    apiFetchMock.mockResolvedValueOnce({
      found: true,
      suggestion: {
        topic: "Tatort",
        tvdbId: 83214,
        showName: "Tatort",
        germanName: null,
        priority: 0,
        matchingStrategy: "ItemTitleIncludes",
        filters: [{ attribute: "duration", type: "GreaterThan", value: "60" }],
        seasonRegex: "",
        episodeRegex: "",
        seasonOffset: 0,
        episodeOffset: 0,
        staticSeason: null,
        seasonMap: {},
        extractField: "title",
        titleRegexRules: [{ type: "regex", field: "title", pattern: "^Tatort:\\s*(.+)" }],
      },
      preview: {
        totalEvaluated: 1,
        matchedCount: 1,
        rejectedCount: 0,
        seriesResolved: true,
        seriesName: "Tatort",
        candidates: [
          {
            channel: "ARD",
            title: "Tatort: Münster",
            matched: true,
            season: 2024,
            episode: 1,
            absoluteEpisode: null,
            extractedAirDate: null,
            extractedTitle: "Münster",
            rejectionReason: null,
            resolvedEpisode: null,
            runtimeRejected: false,
          },
        ],
      },
    });

    render(
      <RulesetEditorDialog
        open
        initial={null}
        draft={SAMPLE_DRAFT}
        writesEnabled={false}
        onClose={vi.fn()}
        onSaved={vi.fn(async () => {})}
      />
    );

    const saveBtn = screen.getByRole("button", { name: "Speichern" }) as HTMLButtonElement;
    const dryRunBtn = screen.getByRole("button", {
      name: "Gegen Katalog testen",
    }) as HTMLButtonElement;
    const suggestBtn = screen.getByRole("button", {
      name: "Muster automatisch vorschlagen",
    }) as HTMLButtonElement;

    expect(saveBtn.disabled).toBe(true);
    expect(dryRunBtn.disabled).toBe(false);
    expect(suggestBtn.disabled).toBe(false);

    await user.click(suggestBtn);
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/rulesets/suggest",
        expect.objectContaining({ method: "POST" })
      )
    );

    expect((screen.getByLabelText("Matching-Strategie") as HTMLSelectElement).value).toBe(
      "ItemTitleIncludes"
    );
    expect(await screen.findByText(/Tatort: Münster/)).toBeTruthy();
  });

  it("opens native <dialog> via showModal(), prompts on Escape when dirty, and closes cleanly when pristine", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const showModalSpy = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    });
    const closeSpy = vi.fn(function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    });

    const originalShowModal = HTMLDialogElement.prototype.showModal;
    const originalClose = HTMLDialogElement.prototype.close;
    HTMLDialogElement.prototype.showModal = showModalSpy;
    HTMLDialogElement.prototype.close = closeSpy;

    try {
      const { container } = render(
        <RulesetEditorDialog
          open
          initial={null}
          draft={SAMPLE_DRAFT}
          onClose={onClose}
          onSaved={vi.fn(async () => {})}
        />
      );

      expect(showModalSpy).toHaveBeenCalledTimes(1);
      const dialog = container.querySelector("dialog")!;

      // Dirty form -> cancel shows unsaved-changes confirmation instead of immediate close
      fireEvent.change(screen.getByLabelText("Mediathek-Topic"), {
        target: { value: "Geändertes Topic" },
      });
      fireEvent(dialog, new Event("cancel", { cancelable: true }));
      expect(onClose).not.toHaveBeenCalled();
      expect(await screen.findByText(/Ungespeicherte Änderungen verwerfen/i)).toBeTruthy();

      await user.click(screen.getByRole("button", { name: "Änderungen verwerfen" }));
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      HTMLDialogElement.prototype.showModal = originalShowModal;
      HTMLDialogElement.prototype.close = originalClose;
    }
  });

  it("loads lightweight /api/inventory?mode=targets&type=series into SearchableCombobox in manual create mode", async () => {
    apiFetchMock.mockResolvedValueOnce({
      mode: "targets",
      series: [{ tvdbId: 83214, title: "Tatort", monitored: true }],
      movies: [],
    });

    render(
      <RulesetEditorDialog
        open
        initial={null}
        draft={null}
        onClose={vi.fn()}
        onSaved={vi.fn(async () => {})}
      />
    );

    const combobox = await screen.findByRole("textbox", {
      name: /Aus Sonarr-Bestand übernehmen/i,
    });
    expect(apiFetchMock).toHaveBeenCalledWith("/api/inventory?mode=targets&type=series");

    fireEvent.focus(combobox);
    fireEvent.change(combobox, { target: { value: "Tatort" } });
    fireEvent.keyDown(combobox, { key: "Enter" });

    expect((screen.getByLabelText("TVDB-ID") as HTMLInputElement).value).toBe("83214");
    expect((screen.getByLabelText("Show-Name") as HTMLInputElement).value).toBe("Tatort");
    expect((screen.getByLabelText("Mediathek-Topic") as HTMLInputElement).value).toBe("Tatort");
  });
});
