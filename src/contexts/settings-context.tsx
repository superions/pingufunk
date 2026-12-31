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
import { ApiClientError, apiFetch, apiFetchResponse } from "@/lib/api-client";
import { confirmedSettings } from "@/lib/settings-confirmation";
import {
  DEFAULT_PRODUCT_SETTINGS,
  invalidSettingKeys,
  isWritableSettingKey,
  type WritableSettingKey,
} from "@/lib/settings-schema";
import type { CredentialSettingKey } from "@/lib/settings-redaction";
import { SettingsResponseOrder } from "@/lib/settings-response-order";

type Settings = Record<WritableSettingKey, string> & Partial<Record<CredentialSettingKey, string>>;

export type PingufunkApiKeyStatus = "present" | "missing" | "invalid" | "unknown";

interface SettingsContextType {
  settings: Settings | null;
  isLoading: boolean;
  error: string | null;
  invalidKeys: WritableSettingKey[];
  arrCredentials: Record<"sonarr" | "radarr", "present" | "missing" | "invalid" | "unknown">;
  pingufunkApiKeyStatus: PingufunkApiKeyStatus;
  uiAuthStatus: PingufunkApiKeyStatus;
  forwardAuthStatus: PingufunkApiKeyStatus;
  webhookStatus: PingufunkApiKeyStatus;
  secretStatuses: Partial<Record<string, PingufunkApiKeyStatus>>;
  updateSetting: (key: WritableSettingKey, value: string) => Promise<void>;
  updateSettings: (updates: Partial<Record<WritableSettingKey, string>>) => Promise<void>;
  resetSetting: (key: WritableSettingKey) => Promise<void>;
  refreshSettings: () => Promise<void>;
}

const SettingsContext = createContext<SettingsContextType | undefined>(undefined);

export function SettingsProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [storedInvalidKeys, setStoredInvalidKeys] = useState<WritableSettingKey[]>([]);
  const [arrCredentials, setArrCredentials] = useState<SettingsContextType["arrCredentials"]>({
    sonarr: "unknown",
    radarr: "unknown",
  });
  const [pingufunkApiKeyStatus, setPingufunkApiKeyStatus] =
    useState<PingufunkApiKeyStatus>("unknown");
  const [uiAuthStatus, setUiAuthStatus] = useState<PingufunkApiKeyStatus>("unknown");
  const [forwardAuthStatus, setForwardAuthStatus] = useState<PingufunkApiKeyStatus>("unknown");
  const [webhookStatus, setWebhookStatus] = useState<PingufunkApiKeyStatus>("unknown");
  const [secretStatuses, setSecretStatuses] = useState<
    Partial<Record<string, PingufunkApiKeyStatus>>
  >({});
  const responseOrder = useRef(new SettingsResponseOrder());
  const hasFetchedForSession = useRef(false);

  const fetchSettings = useCallback(async () => {
    const epoch = responseOrder.current.beginRead();
    try {
      setIsLoading(true);
      setError(null);
      const { data, headers } = await apiFetchResponse<Settings>("/api/settings");
      if (responseOrder.current.isCurrent(epoch)) {
        setSettings(data);
        setStoredInvalidKeys(
          (headers.get("X-Pingufunk-Invalid-Settings") ?? "")
            .split(",")
            .filter(isWritableSettingKey)
        );
        const states = Object.fromEntries(
          (headers.get("X-Pingufunk-Arr-Credentials") ?? "").split(",").map((row) => row.split("="))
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
        setPingufunkApiKeyStatus(parseSecretStatus(headers.get("X-Pingufunk-Api-Key-Status")));
        setUiAuthStatus(parseSecretStatus(headers.get("X-Pingufunk-Ui-Auth-Status")));
        setWebhookStatus(parseSecretStatus(headers.get("X-Pingufunk-Webhook-Status")));
        const parsedSecrets: Partial<Record<string, PingufunkApiKeyStatus>> = {};
        for (const pair of (headers.get("X-Pingufunk-Secret-Statuses") ?? "").split(",")) {
          const [name, statusRaw] = pair.split("=");
          if (!name) continue;
          const status = parseSecretStatus(statusRaw ?? null);
          if (status !== "unknown") parsedSecrets[name] = status;
        }
        setSecretStatuses(parsedSecrets);
        setForwardAuthStatus(parsedSecrets.PINGUFUNK_FORWARD_AUTH_SECRET ?? "unknown");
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
      hasFetchedForSession.current = false;
      setIsLoading(false);
      return;
    }
    if (hasFetchedForSession.current) return;
    hasFetchedForSession.current = true;
    void fetchSettings();
  }, [fetchSettings, pathname]);

  const updateSettings = useCallback(
    (updates: Partial<Record<WritableSettingKey, string>>): Promise<void> => {
      // Preserve response order, including successive writes of the same key.
      // A failed batch does not poison the queue and is never retried automatically.
      const submitted = { ...updates };
      return responseOrder.current.enqueueWrite(async () => {
        setIsLoading(false);
        try {
          let responsePayload: unknown;
          try {
            responsePayload = await apiFetch("/api/settings", {
              method: "POST",
              body: submitted,
            });
          } catch (err) {
            const detail =
              err instanceof ApiClientError && err.message.trim().length > 0
                ? `: ${err.message.trim()}`
                : "";
            throw new Error(
              `Speichern nicht bestätigt${detail}; Einstellungen neu laden, bevor du erneut speicherst`
            );
          }
          const confirmed = confirmedSettings(responsePayload, submitted);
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
    },
    []
  );

  const updateSetting = useCallback(
    (key: WritableSettingKey, value: string) => updateSettings({ [key]: value }),
    [updateSettings]
  );

  const resetSetting = useCallback((key: WritableSettingKey): Promise<void> => {
    // Serialize DELETE resets through the same response-order queue as POST updates.
    return responseOrder.current.enqueueWrite(async () => {
      setIsLoading(false);
      try {
        try {
          await apiFetch(`/api/settings?key=${encodeURIComponent(key)}`, {
            method: "DELETE",
          });
        } catch (err) {
          const detail =
            err instanceof ApiClientError && err.message.trim().length > 0
              ? `: ${err.message.trim()}`
              : "";
          throw new Error(
            `Zurücksetzen nicht bestätigt${detail}; Einstellungen neu laden, bevor du erneut speicherst`
          );
        }
        setError(null);
        setSettings((prev) => (prev ? { ...prev, [key]: DEFAULT_PRODUCT_SETTINGS[key] } : null));
        setStoredInvalidKeys((previous) => previous.filter((item) => item !== key));
      } catch (err) {
        setError(err instanceof Error ? err.message : "Unknown error");
        throw err;
      } finally {
        setIsLoading(false);
      }
    });
  }, []);

  return (
    <SettingsContext.Provider
      value={{
        settings,
        isLoading,
        error,
        arrCredentials,
        pingufunkApiKeyStatus,
        uiAuthStatus,
        forwardAuthStatus,
        webhookStatus,
        secretStatuses,
        invalidKeys: [
          ...new Set([...storedInvalidKeys, ...(settings ? invalidSettingKeys(settings) : [])]),
        ],
        updateSetting,
        updateSettings,
        resetSetting,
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

/** Optional settings reader for layout/dashboard widgets that may render outside SettingsProvider in tests. */
export function useOptionalSettings() {
  return useContext(SettingsContext) ?? null;
}
