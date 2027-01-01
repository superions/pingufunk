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

  it("surfaces error feedback on malformed JSON or server-rejected ReDoS regex and saves cleanly when valid", async () => {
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

    // Invalid JSON in filters blocks dry-run client-side
    const filtersBox = screen.getByLabelText("Filter (JSON-Array)");
    fireEvent.change(filtersBox, { target: { value: "{not-an-array" } });
    await user.click(screen.getByRole("button", { name: "Gegen Katalog testen" }));
    expect((await screen.findByRole("alert")).textContent).toContain("ungültiges JSON");
    expect(apiFetchMock).not.toHaveBeenCalled();

    // Restore valid JSON and simulate server rejecting a ReDoS regex
    fireEvent.change(filtersBox, { target: { value: "[]" } });
    fireEvent.change(screen.getByLabelText("episodeRegex (Capture-Gruppe 1)"), {
      target: { value: "(a+)+$" },
    });
    apiFetchMock.mockRejectedValueOnce(new Error("Unsafe regular expression rejected (ReDoS)"));
    await user.click(screen.getByRole("button", { name: "Gegen Katalog testen" }));
    expect((await screen.findByRole("alert")).textContent).toContain("ReDoS");

    // Fix regex and submit valid form -> calls POST /api/rulesets, onSaved, and onClose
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

  it("opens native <dialog> via showModal(), closes cleanly on Escape/cancel, and renders JSON quick reference", () => {
    const onClose = vi.fn();
    const onSaved = vi.fn(async () => {});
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
          onSaved={onSaved}
        />
      );

      expect(showModalSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/Kurzreferenz: Gültige JSON-Filter/i)).toBeTruthy();
      expect(container.textContent).toContain('"attribute":"channel"');

      const dialog = container.querySelector("dialog");
      expect(dialog).toBeTruthy();
      fireEvent(dialog!, new Event("cancel", { cancelable: true }));
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      HTMLDialogElement.prototype.showModal = originalShowModal;
      HTMLDialogElement.prototype.close = originalClose;
    }
  });

  it("pre-fills bundled template without id and populates suggested patterns from /api/rulesets/test suggest mode", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onSaved = vi.fn(async () => {});

    render(
      <RulesetEditorDialog
        open
        initial={null}
        bundledTemplate={{
          id: 42,
          topic: "Wilsberg",
          tvdbId: 79480,
          showName: "Wilsberg",
          matchingStrategy: "ItemTitleExact",
          priority: 1,
          filters: '[{"attribute":"channel","type":"ExactMatch","value":"ZDF"}]',
          seasonRegex: "",
          episodeRegex: "",
          titleRegexRules: '[{"type":"regex","field":"title","pattern":"^Wilsberg:\\\\s*(.+)"}]',
        }}
        onClose={onClose}
        onSaved={onSaved}
      />
    );

    expect((screen.getByLabelText("Mediathek-Topic") as HTMLInputElement).value).toBe("Wilsberg");
    expect((screen.getByLabelText("TVDB-ID") as HTMLInputElement).value).toBe("79480");

    apiFetchMock.mockResolvedValueOnce({
      topic: "Wilsberg",
      sampleCount: 12,
      matchingStrategy: "SeasonAndEpisodeNumber",
      seasonRegex: "(?<=S)(\\d{1,4})(?=/E)",
      episodeRegex: "(?<=E)(\\d{1,4})(?=\\))",
      titleRegexRules: "[]",
    });

    await user.click(screen.getByRole("button", { name: /Automatisch vorschlagen/i }));
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/api/rulesets/test", {
        method: "POST",
        body: { mode: "suggest", topic: "Wilsberg" },
      })
    );
    expect(
      (screen.getByLabelText("seasonRegex (Capture-Gruppe 1)") as HTMLInputElement).value
    ).toBe("(?<=S)(\\d{1,4})(?=/E)");
    expect(screen.getByText(/12 Katalog-Einträgen vorgeschlagen/i)).toBeTruthy();

    apiFetchMock.mockResolvedValueOnce({ id: "created-1" });
    await user.click(screen.getByRole("button", { name: "Speichern" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    const saveCall = apiFetchMock.mock.calls.find(([url]) => url === "/api/rulesets");
    expect(saveCall?.[1]?.body).not.toHaveProperty("id");
  });
});
