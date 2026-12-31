import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";

const { apiFetchMock } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
}));

vi.mock("@/lib/api-client", () => ({
  apiFetch: apiFetchMock,
}));

vi.mock("@/hooks/use-live-events", () => ({
  useLiveEvents: () => true,
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

import LogsPage from "./page";

describe("LogsPage (/logs) filter race protection & accessibility (P3.3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState({}, "", "/logs");
  });

  afterEach(() => {
    cleanup();
  });

  it("aborts in-flight filter request and discards late previous response on fast filter change", async () => {
    const user = userEvent.setup();
    const signals: AbortSignal[] = [];
    let resolveSlowAll!: (value: unknown) => void;
    const slowAll = new Promise((resolve) => {
      resolveSlowAll = resolve;
    });

    apiFetchMock.mockImplementation((url: string, init?: { signal?: AbortSignal }) => {
      if (url === "/api/diagnostics?filter=all") {
        if (init?.signal) signals.push(init.signal);
        return slowAll;
      }
      if (url === "/api/diagnostics?filter=error") {
        return Promise.resolve({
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
      return Promise.resolve({ events: [] });
    });

    render(<LogsPage />);
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/diagnostics?filter=all",
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      )
    );

    const errorButton = screen.getByRole("button", { name: "Fehler" });
    expect(errorButton.getAttribute("aria-pressed")).toBe("false");

    await user.click(errorButton);
    expect(errorButton.getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(screen.getByText("Aktueller Fehler-Eintrag")).toBeTruthy());
    expect(signals[0]?.aborted).toBe(true);

    // Resolving the aborted "all" request later must NOT overwrite the "error" table.
    await act(async () => {
      resolveSlowAll({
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

    // Sync filter button queries /api/diagnostics?filter=sync.
    const syncButton = screen.getByRole("button", { name: "Sync" });
    await user.click(syncButton);
    expect(syncButton.getAttribute("aria-pressed")).toBe("true");
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/diagnostics?filter=sync",
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      )
    );
  });
});
