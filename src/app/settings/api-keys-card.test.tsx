import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApiKeysCards } from "./api-keys-card";

const BASE_SETTINGS = {
  "download.path": "/downloads",
  "download.quality": "all",
  "download.convertToMkv": "true",
  "download.includeSubtitles": "true",
  "download.includeOriginalAudio": "false",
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
});
