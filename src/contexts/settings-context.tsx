"use client";

import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
  ReactNode,
} from "react";
import { usePathname } from "next/navigation";
import { confirmedSettings } from "@/lib/settings-confirmation";
import { invalidSettingKeys, isWritableSettingKey } from "@/lib/settings-schema";
import { SettingsResponseOrder } from "@/lib/settings-response-order";

interface Settings {
  // General
  "download.path": string;
  "download.quality": string;
  "download.convertToMkv": string;
  "download.includeSubtitles": string;
  "download.includeOriginalAudio": string;
  "download.parallel.mp4": string;
  "download.parallel.hls": string;
  "download.parallel.youtube": string;
  "download.categories": string;
  "download.historyRetentionDays": string;
  "download.historyMaxEntries": string;
  "download.speedLimitKbps": string;
  "download.schedule.enabled": string;
  "download.schedule.startTime": string;
  "download.schedule.endTime": string;
  "download.schedule.speedLimitKbps": string;

  // API Keys
  "api.tvdb.key": string;
  "api.tvdb.pin": string;
  "api.tmdb.key": string;

  // Matching
  "matching.strategy": string;
  "matching.threshold": string;
  "matching.minDuration": string;
  "matching.languagePolicy": string;

  // Cache & Catalogue
  "catalogue.minDurationSeconds": string;
  "cache.ttl.metadata": string;

  // Notifications
  "notifications.format": string;
  "notifications.telegramChatId": string;
  "notifications.onDownloadFailed": string;
  "notifications.onExpiringSoon": string;
  "notifications.onSyncFailed": string;
  "notifications.expiringDays": string;

  // System
  "system.setupComplete": string;

  [key: string]: string;
}

export type PingufunkApiKeyStatus = "present" | "missing" | "invalid" | "unknown";

interface SettingsContextType {
  settings: Settings | null;
  isLoading: boolean;
  error: string | null;
  invalidKeys: string[];
  arrCredentials: Record<"sonarr" | "radarr", "present" | "missing" | "invalid" | "unknown">;
  pingufunkApiKeyStatus: PingufunkApiKeyStatus;
  uiAuthStatus: PingufunkApiKeyStatus;
  webhookStatus: PingufunkApiKeyStatus;
  updateSetting: (key: string, value: string) => Promise<void>;
  updateSettings: (updates: Partial<Settings>) => Promise<void>;
  refreshSettings: () => Promise<void>;
}

const SettingsContext = createContext<SettingsContextType | undefined>(undefined);

export function SettingsProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [storedInvalidKeys, setStoredInvalidKeys] = useState<string[]>([]);
  const [arrCredentials, setArrCredentials] = useState<SettingsContextType["arrCredentials"]>({
    sonarr: "unknown",
    radarr: "unknown",
  });
  const [pingufunkApiKeyStatus, setPingufunkApiKeyStatus] =
    useState<PingufunkApiKeyStatus>("unknown");
  const [uiAuthStatus, setUiAuthStatus] = useState<PingufunkApiKeyStatus>("unknown");
  const [webhookStatus, setWebhookStatus] = useState<PingufunkApiKeyStatus>("unknown");
  const responseOrder = useRef(new SettingsResponseOrder());

  const fetchSettings = useCallback(async () => {
    const epoch = responseOrder.current.beginRead();
    try {
      setIsLoading(true);
      setError(null);
      const res = await fetch("/api/settings", { cache: "no-store" });
      if (!res.ok) throw new Error("Failed to fetch settings");
      const data = await res.json();
      if (responseOrder.current.isCurrent(epoch)) {
        setSettings(data);
        setStoredInvalidKeys(
          (res.headers.get("X-Pingufunk-Invalid-Settings") ?? "")
            .split(",")
            .filter(isWritableSettingKey)
        );
        const states = Object.fromEntries(
          (res.headers.get("X-Pingufunk-Arr-Credentials") ?? "")
            .split(",")
            .map((row) => row.split("="))
        );
        const state = (app: "sonarr" | "radarr") =>
          ["present", "missing", "invalid"].includes(states[app])
            ? (states[app] as "present" | "missing" | "invalid")
            : "unknown";
        setArrCredentials({ sonarr: state("sonarr"), radarr: state("radarr") });
        const parseSecretStatus = (raw: string | null): PingufunkApiKeyStatus =>
          raw && ["present", "missing", "invalid"].includes(raw)
            ? (raw as "present" | "missing" | "invalid")
            : "unknown";
        setPingufunkApiKeyStatus(parseSecretStatus(res.headers.get("X-Pingufunk-Api-Key-Status")));
        setUiAuthStatus(parseSecretStatus(res.headers.get("X-Pingufunk-Ui-Auth-Status")));
        setWebhookStatus(parseSecretStatus(res.headers.get("X-Pingufunk-Webhook-Status")));
      }
    } catch (err) {
      if (responseOrder.current.isCurrent(epoch))
        setError(err instanceof Error ? err.message : "Unknown error");
    } finally {
      if (responseOrder.current.isCurrent(epoch)) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (pathname === "/login") {
      setIsLoading(false);
      return;
    }
    void fetchSettings();
  }, [fetchSettings, pathname]);

  const updateSettings = useCallback((updates: Partial<Settings>): Promise<void> => {
    // Preserve response order, including successive writes of the same key.
    // A failed batch does not poison the queue and is never retried automatically.
    const submitted = { ...updates };
    return responseOrder.current.enqueueWrite(async () => {
      setIsLoading(false);
      try {
        const res = await fetch("/api/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(submitted),
        });
        if (!res.ok)
          throw new Error(
            "Speichern nicht bestätigt; Einstellungen neu laden, bevor du erneut speicherst"
          );
        const confirmed = confirmedSettings(await res.json(), submitted);
        setError(null);
        setSettings((prev) => (prev ? { ...prev, ...confirmed } : null));
        setStoredInvalidKeys((previous) =>
          previous.filter((key) => !Object.hasOwn(confirmed, key))
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : "Unknown error");
        throw err;
      } finally {
        setIsLoading(false);
      }
    });
  }, []);

  const updateSetting = useCallback(
    (key: string, value: string) => updateSettings({ [key]: value }),
    [updateSettings]
  );

  return (
    <SettingsContext.Provider
      value={{
        settings,
        isLoading,
        error,
        arrCredentials,
        pingufunkApiKeyStatus,
        uiAuthStatus,
        webhookStatus,
        invalidKeys: [
          ...new Set([...storedInvalidKeys, ...(settings ? invalidSettingKeys(settings) : [])]),
        ],
        updateSetting,
        updateSettings,
        refreshSettings: fetchSettings,
      }}
    >
      {children}
    </SettingsContext.Provider>
  );
}

export function useSettings() {
  const context = useContext(SettingsContext);
  if (context === undefined) {
    throw new Error("useSettings must be used within a SettingsProvider");
  }
  return context;
}
