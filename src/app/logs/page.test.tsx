import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import type { LiveActivityEvent } from "@/lib/live-events";

const { apiFetchMock, enqueueUiNzbMock, writesEnabledState, sseCallbackRef } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
  enqueueUiNzbMock: vi.fn(),
  writesEnabledState: { current: true },
  sseCallbackRef: { current: null as ((event: LiveActivityEvent) => void) | null },
}));

vi.mock("@/lib/api-client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api-client")>("@/lib/api-client");
  return {
    ...actual,
    apiFetch: apiFetchMock,
  };
});

vi.mock("@/lib/ui-enqueue", () => ({
  enqueueUiNzb: enqueueUiNzbMock,
  UiEnqueueError: class UiEnqueueError extends Error {
    readonly uncertain: boolean;
    constructor(message: string, options?: { uncertain?: boolean }) {
      super(message);
      this.uncertain = options?.uncertain ?? true;
    }
  },
}));

vi.mock("@/contexts/live-events-context", () => ({
  useWritesEnabled: () => writesEnabledState.current,
  useLiveEventsStatus: () => ({
    connected: true,
    status: "connected",
    badges: { activeDownloads: 0, expiringSoon: 0 },
  }),
}));

vi.mock("@/hooks/use-live-events", () => ({
  useLiveEvents: (opts?: { onActivityRecorded?: (event: LiveActivityEvent) => void }) => {
    sseCallbackRef.current = opts?.onActivityRecorded ?? null;
    return true;
  },
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

import { buildActivityExportCsv, buildActivityExportJson } from "./activity-export";
import LogsPage from "./page";

describe("LogsPage (/logs) persistent audit log, pause/export & Match-Debugger (R6.5)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    writesEnabledState.current = true;
    sseCallbackRef.current = null;
    window.history.replaceState({}, "", "/logs");
  });

  afterEach(() => {
    cleanup();
  });

  it("aborts in-flight filter request, discards late responses, supports Sync filter + search, and holds rows stable while paused", async () => {
    const user = userEvent.setup();
    const signals: AbortSignal[] = [];
    let resolveSlowAll!: (value: unknown) => void;
    const slowAll = new Promise((resolve) => {
      resolveSlowAll = resolve;
    });

    apiFetchMock.mockImplementation((url: string, init?: { signal?: AbortSignal }) => {
      if (url.startsWith("/api/diagnostics?filter=all")) {
        if (init?.signal) signals.push(init.signal);
        return slowAll;
      }
      if (url.startsWith("/api/diagnostics?filter=error")) {
        return Promise.resolve({
          total: 1,
          source: "database",
          events: [
            {
              id: "err-1",
              timestamp: "2026-12-27T18:00:00.000Z",
              category: "error",
              type: "worker.error",
              target: "Aktueller Fehler-Eintrag",
              outcome: "error",
            },
          ],
        });
      }
      if (url.startsWith("/api/diagnostics?filter=sync")) {
        return Promise.resolve({
          total: 1,
          source: "database",
          events: [
            {
              id: "sync-1",
              timestamp: "2026-12-27T18:05:00.000Z",
              category: "sync",
              type: "catalogue.diff",
              target: "Filmliste-diff",
              outcome: "ok",
            },
          ],
        });
      }
      return Promise.resolve({ total: 0, events: [] });
    });

    render(<LogsPage />);
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/diagnostics?filter=all&limit=50",
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      )
    );

    const errorButton = screen.getByRole("button", { name: "Fehler" });
    await user.click(errorButton);
    expect(errorButton.getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(screen.getByText("Aktueller Fehler-Eintrag")).toBeTruthy());
    expect(signals[0]?.aborted).toBe(true);

    // Resolving the aborted "all" request later must NOT overwrite the "error" table.
    await act(async () => {
      resolveSlowAll({
        total: 1,
        events: [
          {
            id: "stale-all-1",
            timestamp: "2026-12-27T17:59:00.000Z",
            category: "search",
            type: "newznab.tvsearch",
            target: "Veralteter Alle-Eintrag",
            outcome: "ok",
          },
        ],
      });
      await Promise.resolve();
    });
    expect(screen.getByText("Aktueller Fehler-Eintrag")).toBeTruthy();
    expect(screen.queryByText("Veralteter Alle-Eintrag")).toBeNull();

    // Switch to Sync filter
    await user.click(screen.getByRole("button", { name: "Sync" }));
    expect(await screen.findByText("Filmliste-diff")).toBeTruthy();

    // Pause live stream -> incoming SSE event does NOT shift table, increments resume counter!
    await user.click(screen.getByRole("button", { name: /Live pausieren/i }));
    act(() => {
      sseCallbackRef.current?.({
        id: "sync-live-paused",
        timestamp: "2026-12-27T18:06:00.000Z",
        category: "sync",
        type: "inventory.sonarr",
        target: "Pausierter Live-Eintrag",
        outcome: "ok",
      });
    });
    expect(screen.queryByText("Pausierter Live-Eintrag")).toBeNull();
    expect(screen.getByRole("button", { name: /Fortsetzen \(\+1\)/i })).toBeTruthy();

    // Full-text search sends `q` to /api/diagnostics
    fireEvent.change(screen.getByLabelText("Ereignisse durchsuchen"), {
      target: { value: "Filmliste" },
    });
    await user.click(screen.getByRole("button", { name: "Suchen" }));
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/diagnostics?filter=sync&q=Filmliste&limit=50",
        expect.any(Object)
      )
    );
  });

  it("exports sanitized JSON/CSV with zero secrets and neutralizes CSV formula injection", () => {
    const sample: LiveActivityEvent[] = [
      {
        id: "ev-1",
        timestamp: "2026-12-31T10:00:00.000Z",
        category: "sync",
        type: "catalogue.sync",
        target: '=HYPERLINK("http://evil")',
        outcome: "ok",
        detail: "apikey=[REDACTED], rows=100",
        releaseSample: ["Tatort.S01E01"],
      },
    ];
    const csv = buildActivityExportCsv(sample);
    expect(csv).toContain("'=HYPERLINK(");
    expect(csv).toContain("[REDACTED]");
    const json = JSON.parse(buildActivityExportJson(sample)) as {
      count: number;
      events: LiveActivityEvent[];
    };
    expect(json.count).toBe(1);
    expect(json.events[0]?.detail).toBe("apikey=[REDACTED], rows=100");
  });

  it("wires Match-Debugger SearchableCombobox, URL sync, direct enqueue, and universal ruleset-draft links", async () => {
    const user = userEvent.setup();
    apiFetchMock.mockImplementation((url: string) => {
      if (url.startsWith("/api/diagnostics?")) {
        return Promise.resolve({ total: 0, events: [] });
      }
      if (url === "/api/inventory?mode=targets") {
        return Promise.resolve({
          mode: "targets",
          series: [{ tvdbId: 83214, title: "Tatort", monitored: true }],
          movies: [],
        });
      }
      if (url === "/api/diagnostics/match-explain") {
        return Promise.resolve({
          query: { kind: "series", tvdbId: 83214 },
          target: {
            found: true,
            source: "arr_inventory",
            title: "Tatort",
            year: null,
            runtimeMinutes: 90,
            aliases: [],
          },
          catalogueCount: 2,
          matchedCount: 1,
          rejectedCount: 1,
          candidates: [
            {
              channel: "ARD",
              topic: "Tatort",
              title: "Tatort: Münster",
              durationSeconds: 5400,
              broadcastAt: 1735600000,
              enrichment: {
                cached: true,
                sourceModule: "ard",
                audioLanguage: "deu",
                resolution: "1920x1080",
                audioDescription: false,
                signLanguage: false,
                originalVersion: false,
                clearSpeech: false,
                availableUntil: null,
              },
              languagePolicy: {
                allowed: true,
                audioEvidence: "german",
                reason: "Deutsch nachgewiesen",
              },
              matching: { matched: true, detail: "Zugeordnet zu S2024E01" },
              verdict: "matched",
              releaseTitle: "Tatort.S2024E01.1080p.WEB-DL-ARD",
              enqueue: {
                nzb: "signed-nzb-token",
                fingerprint: "fp-1",
                quality: "hd",
                title: "Tatort.S2024E01.1080p.WEB-DL-ARD",
                category: "sonarr",
              },
              rejectionStage: null,
              rejectionReason: null,
            },
            {
              channel: "ARD",
              topic: "Tatort",
              title: "Tatort (Audiodeskription)",
              durationSeconds: 5400,
              broadcastAt: 1735600000,
              enrichment: {
                cached: true,
                sourceModule: "ard",
                audioLanguage: "deu",
                resolution: null,
                audioDescription: true,
                signLanguage: false,
                originalVersion: false,
                clearSpeech: false,
                availableUntil: null,
              },
              languagePolicy: {
                allowed: false,
                audioEvidence: "german",
                reason: "Audiodeskription ausgeschlossen",
              },
              matching: { matched: true, detail: "Zugeordnet zu S2024E01" },
              verdict: "rejected",
              releaseTitle: null,
              rejectionStage: "language_policy",
              rejectionReason: "Audiodeskription ausgeschlossen",
            },
          ],
        });
      }
      return Promise.resolve({});
    });
    enqueueUiNzbMock.mockResolvedValueOnce("dl-1");

    render(<LogsPage />);
    await user.click(screen.getByRole("tab", { name: "Match-Diagnose" }));

    const combobox = await screen.findByRole("textbox", {
      name: /Aus überwachtem Bestand übernehmen/i,
    });
    fireEvent.focus(combobox);
    fireEvent.change(combobox, { target: { value: "Tatort" } });
    fireEvent.keyDown(combobox, { key: "Enter" });

    await user.click(screen.getByRole("button", { name: /Dry-Run starten/i }));

    expect(await screen.findByText("Tatort.S2024E01.1080p.WEB-DL-ARD")).toBeTruthy();
    expect(window.location.search).toContain("tab=match");
    expect(window.location.search).toContain("tvdbId=83214");

    // Universal Ruleset-Entwurf links exist BOTH in header AND on language_policy rejection!
    const draftLinks = screen.getAllByRole("link", { name: /Ruleset-Entwurf erstellen/i });
    expect(draftLinks.length).toBeGreaterThanOrEqual(2);

    // Direct-Enqueue works on matched hit
    await user.click(screen.getByRole("button", { name: /In Warteschlange/i }));
    await waitFor(() =>
      expect(enqueueUiNzbMock).toHaveBeenCalledWith(
        expect.objectContaining({
          nzb: "signed-nzb-token",
          category: "sonarr",
          fingerprint: "fp-1",
        }),
        false
      )
    );
    expect(await screen.findByRole("button", { name: /Eingereiht/i })).toBeTruthy();
  });

  it("looks up a decision report by X-Pingufunk-Diagnostic-Id UUID via GET /api/diagnostics/decisions/[id] (R7.1)", async () => {
    const user = userEvent.setup();
    const diagUuid = "11111111-2222-4333-8444-555555555555";
    apiFetchMock.mockImplementation((url: string) => {
      if (url.startsWith("/api/diagnostics?filter=")) {
        return Promise.resolve({ total: 0, source: "memory", events: [] });
      }
      if (url === `/api/diagnostics/decisions/${diagUuid}`) {
        return Promise.resolve({
          report: {
            version: 1,
            correlationId: diagUuid,
            state: "recorded",
            events: [
              { stage: "identity", reason: "coordinate_conflict", evidence: "proven", count: 3 },
            ],
            overflow: false,
          },
        });
      }
      return Promise.resolve({});
    });

    render(<LogsPage />);
    const input = screen.getByLabelText(/Diagnose-ID abrufen/i);
    await user.type(input, diagUuid);
    await user.click(screen.getByRole("button", { name: "Abrufen" }));

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(`/api/diagnostics/decisions/${diagUuid}`)
    );
    expect(
      await screen.findByText(/Identität: Episodenkoordinaten widersprüchlich · belegt \(3\)/)
    ).toBeTruthy();
  });
});
