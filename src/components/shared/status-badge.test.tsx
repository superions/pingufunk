import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";

vi.mock("next/navigation", () => ({
  usePathname: () => "/settings",
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...props
  }: {
    href: string;
    children: ReactNode;
    className?: string;
  }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/api-client", () => ({
  apiFetch: vi.fn(async () => ({ enabled: false, authenticated: false })),
}));

vi.mock("@/contexts/settings-context", () => ({
  useSettings: () => ({
    refreshSettings: vi.fn(async () => undefined),
  }),
}));

import { getStatusBadge } from "./status-badge";
import { Sidebar } from "@/components/layout/sidebar";
import { WantedSeriesTable } from "@/app/shows/wanted-series-table";
import { ConfigBackupCard } from "@/app/settings/config-backup-card";

describe("getStatusBadge, German Sidebar & semantic link/button structure (P3.3)", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders consistent German semantic badges for all SAB download statuses including converting and paused", () => {
    const cases: Array<[string, string]> = [
      ["Downloading", "Lädt"],
      ["extracting", "Konvertiert"],
      ["converting", "Konvertiert"],
      ["Queued", "Warteschlange"],
      ["Completed", "Abgeschlossen"],
      ["Failed", "Fehlgeschlagen"],
      ["Paused", "Pausiert"],
      ["CustomStatus", "CustomStatus"],
    ];

    for (const [status, expectedLabel] of cases) {
      const { container, unmount } = render(getStatusBadge(status));
      expect(container.textContent).toBe(expectedLabel);
      expect(container.firstElementChild?.tagName).toBe("SPAN");
      unmount();
    }
  });

  it("uses German label Einstellungen with aria-current and explicit collapse toggle in Sidebar", () => {
    render(<Sidebar />);
    const settingsLink = screen.getByRole("link", { name: "Einstellungen" });
    expect(settingsLink).toBeTruthy();
    expect(settingsLink.getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Dashboard" }).getAttribute("aria-current")).toBeNull();
    expect(screen.queryByText("Settings")).toBeNull();
    expect(screen.getByRole("button", { name: /Seitenleiste einklappen/i })).toBeTruthy();
  });

  it("never nests <button> inside <a> in WantedSeriesTable or ConfigBackupCard", () => {
    const { container } = render(
      <div>
        <WantedSeriesTable
          series={[
            {
              kind: "series",
              tvdbId: 83214,
              title: "Tatort",
              missingEpisodeCount: 1,
              sampleEpisodes: [],
              syncedAt: "2026-12-27T18:00:00.000Z",
              earliestAvailableUntil: null,
              sources: [],
              status: "not_found",
              matchExplainHref: "/logs?tab=match&kind=series&tvdbId=83214",
              searchHref: "/search?q=Tatort",
              episodes: [
                {
                  seasonNumber: 2026,
                  episodeNumber: 1,
                  title: "Folge 1",
                  airDate: "2026-01-01",
                  earliestAvailableUntil: null,
                  sources: [],
                  status: "not_found",
                  matchExplainHref:
                    "/logs?tab=match&kind=series&tvdbId=83214&season=2026&episode=1",
                },
              ],
            },
          ]}
        />
        <ConfigBackupCard />
      </div>
    );

    expect(container.querySelectorAll("a button").length).toBe(0);
    expect(container.querySelectorAll("button a").length).toBe(0);
    expect(screen.getByRole("link", { name: /Match prüfen/i })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Suchen/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Konfiguration exportieren/i })).toBeTruthy();
  });
});
