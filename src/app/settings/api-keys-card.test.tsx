import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { apiFetchMock } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
}));

vi.mock("@/lib/api-client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api-client")>("@/lib/api-client");
  return {
    ...actual,
    apiFetch: apiFetchMock,
  };
});

import { ApiClientError } from "@/lib/api-client";
import { ApiKeysCards } from "./api-keys-card";

const BASE_SETTINGS = {
  "download.path": "/downloads",
  "download.quality": "all",
  "download.convertToMkv": "true",
  "download.includeSubtitles": "true",
  "download.includeOriginalAudio": "false",
  "download.autoRetryOnRestart": "false",
  "download.parallel.mp4": "4",
  "download.parallel.hls": "1",
  "download.parallel.youtube": "1",
  "download.categories": "",
  "download.historyRetentionDays": "0",
  "download.historyMaxEntries": "0",
  "download.speedLimitKbps": "0",
  "download.schedule.enabled": "false",
  "download.schedule.startTime": "07:00",
  "download.schedule.endTime": "23:00",
  "download.schedule.speedLimitKbps": "0",
  "provider.mediathekview.enabled": "true",
  "provider.orf.enabled": "false",
  "provider.srf.enabled": "true",
  "provider.youtube.enabled": "false",
  "matching.strategy": "fuzzy",
  "matching.threshold": "0.7",
  "matching.minDuration": "300",
  "matching.movie.tolerancePercent": "10",
  "matching.sonarr.tolerancePercent": "10",
  "matching.movie.yearTolerance": "1",
  "matching.languagePolicy": "{}",
  "integration.sonarr.enabled": "false",
  "integration.sonarr.url": "",
  "integration.sonarr.windowDays": "14",
  "integration.sonarr.inventoryMaxMiB": "20",
  "integration.radarr.enabled": "false",
  "integration.radarr.url": "",
  "integration.radarr.inventoryMaxMiB": "10",
  "inventory.syncIntervalMinutes": "15",
  "catalogue.minDurationSeconds": "120",
  "cache.ttl.metadata": "86400",
  "notifications.format": "generic",
  "notifications.telegramChatId": "",
  "notifications.onDownloadCompleted": "false",
  "notifications.onDownloadFailed": "false",
  "notifications.onExpiringSoon": "false",
  "notifications.onSyncFailed": "false",
  "notifications.expiringDays": "3",
  "system.setupComplete": "true",
};

describe("ApiKeysCards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("warns explicitly when Web-UI password is active without PINGUFUNK_API_KEY", () => {
    const { rerender } = render(
      <ApiKeysCards
        settings={BASE_SETTINGS}
        pingufunkApiKeyStatus="missing"
        uiAuthStatus="present"
        webhookStatus="missing"
      />
    );
    expect(screen.getByRole("alert").textContent).toContain("PINGUFUNK_API_KEY");
    expect(screen.getByRole("alert").textContent).toContain("/api/download");

    rerender(
      <ApiKeysCards
        settings={BASE_SETTINGS}
        pingufunkApiKeyStatus="present"
        uiAuthStatus="present"
        webhookStatus="missing"
      />
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("renders Alle Sitzungen abmelden only when UI auth is present, disables in read-only mode, and confirms POST /api/auth/logout-all (W2.1)", async () => {
    const { rerender } = render(
      <ApiKeysCards
        settings={BASE_SETTINGS}
        pingufunkApiKeyStatus="present"
        uiAuthStatus="missing"
        webhookStatus="missing"
        writesEnabled={true}
      />
    );
    expect(screen.queryByRole("button", { name: /Alle Sitzungen abmelden/i })).toBeNull();

    // Read-only maintenance mode disables the revocation button.
    rerender(
      <ApiKeysCards
        settings={BASE_SETTINGS}
        pingufunkApiKeyStatus="present"
        uiAuthStatus="present"
        webhookStatus="missing"
        writesEnabled={false}
      />
    );
    const disabledBtn = screen.getByRole("button", {
      name: /Alle Sitzungen abmelden/i,
    }) as HTMLButtonElement;
    expect(disabledBtn.disabled).toBe(true);

    // Writable mode opens confirmation dialog and surfaces API failure cleanly.
    rerender(
      <ApiKeysCards
        settings={BASE_SETTINGS}
        pingufunkApiKeyStatus="present"
        uiAuthStatus="present"
        webhookStatus="missing"
        writesEnabled={true}
      />
    );
    apiFetchMock.mockRejectedValueOnce(
      new ApiClientError({
        status: 503,
        message: "Sitzungsstatus derzeit nicht verfügbar.",
        headers: new Headers(),
      })
    );
    fireEvent.click(screen.getByRole("button", { name: /Alle Sitzungen abmelden/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^Alle abmelden$/i }));

    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith("/api/auth/logout-all", { method: "POST" });
      expect(screen.getByRole("alert").textContent).toContain(
        "Sitzungsstatus derzeit nicht verfügbar."
      );
    });
  });
});
