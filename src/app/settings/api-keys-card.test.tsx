import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApiKeysCards } from "./api-keys-card";
import { SecretsOverviewCard } from "./secrets-overview-card";

const BASE_SETTINGS = {
  "download.path": "/downloads",
  "download.quality": "all",
  "download.convertToMkv": "true",
  "download.includeSubtitles": "true",
  "download.includeOriginalAudio": "false",
  "download.preferSurroundAudio": "false",
  "download.includeAdditionalAudioTracks": "false",
  "download.embedCoverArt": "false",
  "download.writeNfo": "false",
  "download.parallel.mp4": "4",
  "download.parallel.hls": "1",
  "download.parallel.youtube": "1",
  "download.categories": "",
  "download.historyRetentionDays": "0",
  "download.failedRetentionDays": "0",
  "download.historyMaxEntries": "0",
  "download.autoCleanOrphans": "false",
  "download.autoRetryMaxAttempts": "2",
  "download.resumeAcrossRestarts": "true",
  "download.speedLimitKbps": "0",
  "download.schedule.enabled": "false",
  "download.schedule.startTime": "07:00",
  "download.schedule.endTime": "23:00",
  "download.schedule.speedLimitKbps": "0",
  "provider.mediathekview.enabled": "true",
  "provider.orf.enabled": "false",
  "provider.srf.enabled": "true",
  "provider.youtube.enabled": "false",
  "youtube.allowAgeRestricted": "false",
  "youtube.sponsorblock.mode": "off",
  "youtube.maxEntriesPerSource": "1000",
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
  "integration.sonarr.inventoryMaxMiB": "16",
  "integration.sonarr.tagFilter": "",
  "integration.radarr.enabled": "false",
  "integration.radarr.url": "",
  "integration.radarr.inventoryMaxMiB": "10",
  "integration.radarr.tagFilter": "",
  "inventory.syncIntervalMinutes": "15",
  "inventory.includeCutoffUnmet": "false",
  "catalogue.minDurationSeconds": "120",
  "cache.ttl.metadata": "86400",
  "notifications.format": "generic",
  "notifications.telegramChatId": "",
  "notifications.onDownloadCompleted": "false",
  "notifications.onDownloadFailed": "false",
  "notifications.onExpiringSoon": "false",
  "notifications.onSyncFailed": "false",
  "notifications.onWorkerAlert": "false",
  "notifications.onDiskLow": "false",
  "notifications.onAuthLockout": "false",
  "notifications.expiringDays": "3",
  "notifications.diskLowThresholdMiB": "2048",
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

  it("shows Forward-Auth proxy secret status, missing API-key warning, and TMDB invalid Bearer-JWT hint (R1.4a)", () => {
    render(
      <ApiKeysCards
        settings={BASE_SETTINGS}
        pingufunkApiKeyStatus="missing"
        uiAuthStatus="missing"
        forwardAuthStatus="present"
        webhookStatus="missing"
        secretStatuses={{
          PINGUFUNK_FORWARD_AUTH_SECRET: "present",
          PINGUFUNK_TMDB_READ_TOKEN: "invalid",
        }}
      />
    );
    expect(screen.getByText(/Forward-Auth-Proxy-Secret: Konfiguriert/)).toBeTruthy();
    const alerts = screen.getAllByRole("alert");
    expect(alerts.some((node) => node.textContent?.includes("PINGUFUNK_API_KEY"))).toBe(true);
    expect(alerts.some((node) => node.textContent?.includes("TMDB-v3-API-Key"))).toBe(true);
    expect(alerts.some((node) => node.textContent?.includes("eyJ"))).toBe(true);
  });

  it("renders Release-Token-Secret status badge and invalid configuration alert (R1.3)", () => {
    const { rerender } = render(
      <ApiKeysCards
        settings={BASE_SETTINGS}
        pingufunkApiKeyStatus="present"
        uiAuthStatus="missing"
        webhookStatus="missing"
        secretStatuses={{
          PINGUFUNK_TOKEN_SECRET: "present",
        }}
      />
    );
    expect(screen.getByText(/Release-Token-Secret: Konfiguriert/)).toBeTruthy();

    rerender(
      <ApiKeysCards
        settings={BASE_SETTINGS}
        pingufunkApiKeyStatus="present"
        uiAuthStatus="missing"
        webhookStatus="missing"
        secretStatuses={{
          PINGUFUNK_TOKEN_SECRET: "invalid",
        }}
      />
    );
    expect(screen.getByText(/Release-Token-Secret: Fehlkonfiguriert/)).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("PINGUFUNK_TOKEN_SECRET");
  });

  it("renders SecretsOverviewCard with unified status badges across all server secret groups (R6.6)", () => {
    render(
      <SecretsOverviewCard
        settings={BASE_SETTINGS}
        arrCredentials={{ sonarr: "present", radarr: "missing" }}
        pingufunkApiKeyStatus="present"
        uiAuthStatus="missing"
        forwardAuthStatus="present"
        webhookStatus="present"
        secretStatuses={{
          PINGUFUNK_TVDB_PIN: "present",
          PINGUFUNK_WEBHOOK_TOKEN: "present",
          PINGUFUNK_PROXY_ORF_URL: "invalid",
        }}
      />
    );
    expect(screen.getByText("Übersicht aller Server-Secrets")).toBeTruthy();
    expect(screen.getByText("TVDB Subscriber-PIN (optional)")).toBeTruthy();
    expect(screen.getByText("Webhook-Token (optional)")).toBeTruthy();
    expect(screen.getByText("ORF-Sender-Proxy (AT)")).toBeTruthy();
    expect(screen.getByText("1 fehlerhaft")).toBeTruthy();
  });
});
