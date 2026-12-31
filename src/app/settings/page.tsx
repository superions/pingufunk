"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { PageHeader } from "@/components/shared/page-header";
import { CardSkeleton } from "@/components/shared/skeletons";
import { StickySaveBar } from "@/components/shared/sticky-save-bar";
import { useWritesEnabled } from "@/contexts/live-events-context";
import { useSettings } from "@/contexts/settings-context";
import { useSettingsForm } from "@/hooks/use-settings-form";
import { apiFetch } from "@/lib/api-client";
import { parseSystemInformation, type SystemInformation } from "@/lib/system-information";
import { tabForSettingKey, VALID_SETTINGS_TABS, type SettingsTab } from "./settings-search-index";
import { SettingsSearchBar, SettingsTabsBar } from "./settings-navigation";
import { ApiKeysCards } from "./api-keys-card";
import { EnrichmentCacheCard } from "./enrichment-cache-card";
import { GeneralSettingsCards } from "./general-settings-cards";
import { MatchingCoreCard } from "./matching-core-card";
import {
  CatalogueSyncCard,
  InventorySyncCard,
  LanguageSettingsCard,
  RadarrMetadataCard,
  SonarrMetadataCard,
  ToleranceSettingsCard,
} from "./matching-settings-cards";
import { MetadataCacheCard } from "./metadata-cache-card";
import { OrphanFilesCard } from "./orphan-files-card";
import { SecretsOverviewCard } from "./secrets-overview-card";
import { SettingsSaveBanner } from "./settings-save-banner";
import { SystemInfoCard } from "./system-info-card";
import { YoutubeSettings } from "./youtube-settings";

export default function SettingsPage() {
  const writesEnabled = useWritesEnabled();
  const {
    settings,
    isLoading,
    error,
    invalidKeys,
    arrCredentials,
    pingufunkApiKeyStatus,
    uiAuthStatus,
    forwardAuthStatus,
    webhookStatus,
    secretStatuses,
    updateSettings,
    resetSetting,
    refreshSettings,
  } = useSettings();
  const form = useSettingsForm({ settings, updateSettings, resetSetting });
  const { dirtyKeys, resetDraft, handleSaveAll, isSaving, saveFeedback, dismissSaveFeedback } =
    form;

  const [activeTab, setActiveTab] = useState<SettingsTab>("general");
  const [searchQuery, setSearchQuery] = useState("");
  const [youtubeDirty, setYoutubeDirty] = useState(false);
  const [tabSwitchNotice, setTabSwitchNotice] = useState<string | null>(null);
  const [systemInfo, setSystemInfo] = useState<SystemInformation | null>(null);
  const [systemError, setSystemError] = useState<string | null>(null);
  const [isReadingSystem, setIsReadingSystem] = useState(false);
  const refreshing = useRef(false);
  const systemGeneration = useRef(0);

  const fetchSystemInfo = useCallback(async () => {
    const generation = ++systemGeneration.current;
    setIsReadingSystem(true);
    setSystemError(null);
    try {
      const raw = await apiFetch<unknown>("/api/system", { timeoutMs: 5_000 });
      const data = parseSystemInformation(raw);
      if (!data) throw new Error("System snapshot unconfirmed");
      if (generation === systemGeneration.current) setSystemInfo(data);
    } catch {
      if (generation === systemGeneration.current) {
        setSystemInfo(null);
        setSystemError(
          "Systeminformationen sind unbestätigt: Datenbank/Schema oder Antwort derzeit nicht verfügbar. Kein bestätigter gesunder Zustand."
        );
      }
    } finally {
      if (generation === systemGeneration.current) setIsReadingSystem(false);
    }
  }, []);

  // Read optional ?tab=... deep-link client-side (e.g. /settings?tab=matching from /shows).
  useEffect(() => {
    const param = new URLSearchParams(window.location.search).get("tab") as SettingsTab | null;
    if (param && VALID_SETTINGS_TABS.has(param)) {
      setActiveTab(param);
      if (param === "system") void fetchSystemInfo();
    }
  }, [fetchSystemInfo]);

  // Warn on page unload when form or YouTube register has unsaved drafts.
  const hasAnyUnsaved = dirtyKeys.length > 0 || youtubeDirty;
  useEffect(() => {
    if (!hasAnyUnsaved) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hasAnyUnsaved]);

  const handleTabChange = (nextRaw: string) => {
    const next = VALID_SETTINGS_TABS.has(nextRaw as SettingsTab)
      ? (nextRaw as SettingsTab)
      : "general";
    if (next !== activeTab && (dirtyKeys.length > 0 || (activeTab === "youtube" && youtubeDirty))) {
      setTabSwitchNotice(
        "Ungespeicherte Entwürfe bleiben erhalten — bitte vor dem Verlassen speichern oder verwerfen."
      );
    } else {
      setTabSwitchNotice(null);
    }
    setActiveTab(next);
    const params = new URLSearchParams(window.location.search);
    if (next === "general") params.delete("tab");
    else params.set("tab", next);
    const qs = params.toString();
    window.history.replaceState(
      window.history.state,
      "",
      qs ? `${window.location.pathname}?${qs}` : window.location.pathname
    );
    if (next === "system") void fetchSystemInfo();
  };

  const handleRefresh = async () => {
    if (refreshing.current || isSaving) return;
    refreshing.current = true;
    try {
      resetDraft();
      setTabSwitchNotice(null);
      await refreshSettings();
    } finally {
      refreshing.current = false;
    }
  };

  const dirtyTabs = useMemo(() => {
    const counts: Partial<Record<SettingsTab, number>> = {};
    for (const key of dirtyKeys) {
      const tab = tabForSettingKey(key);
      counts[tab] = (counts[tab] ?? 0) + 1;
    }
    if (youtubeDirty) counts.youtube = (counts.youtube ?? 0) + 1;
    return counts;
  }, [dirtyKeys, youtubeDirty]);

  if (isLoading && !settings) {
    return (
      <div className="p-4 md:p-6 lg:p-8 max-w-6xl mx-auto space-y-6">
        <CardSkeleton count={4} columns={2} />
      </div>
    );
  }

  if (!settings) {
    return (
      <div className="p-8 max-w-6xl mx-auto space-y-4">
        <p role="alert" className="text-sm text-status-error">
          Einstellungen konnten nicht geladen werden. Es werden keine Ersatzwerte gespeichert.
        </p>
        <Button onClick={() => void refreshSettings()}>Erneut laden</Button>
      </div>
    );
  }

  return (
    <div className="p-4 md:p-6 lg:p-8 max-w-6xl mx-auto space-y-6 pb-24">
      <PageHeader
        title="Einstellungen"
        description="Konfiguration für Downloads, Matching, Quellen, Server-Secrets, Caches und Systemstatus."
        actions={
          <Button
            variant="outline"
            onClick={() => void handleRefresh()}
            disabled={isSaving || isLoading}
            aria-busy={isLoading}
          >
            <RefreshCw className={`w-4 h-4 ${isLoading ? "animate-spin" : ""}`} />
            Gespeicherten Stand neu laden
          </Button>
        }
      />

      {invalidKeys.length > 0 && (
        <p
          role="alert"
          className="rounded-md border border-status-error-border bg-status-error-surface px-4 py-3 text-sm text-status-error"
        >
          Ungültiger gespeicherter Stand: {invalidKeys.join(", ")}. Die Daten bleiben erhalten.
          Betroffene Werte ausdrücklich korrigieren; Matching verwendet keine stillen Ersatzregeln.
        </p>
      )}
      {error && !saveFeedback?.error && (
        <p role="alert" className="text-sm text-status-error">
          {error}
        </p>
      )}
      {tabSwitchNotice && hasAnyUnsaved && (
        <output className="block rounded-md border border-status-warning-border bg-status-warning-surface px-4 py-2 text-xs text-status-warning">
          {tabSwitchNotice}
        </output>
      )}
      <SettingsSaveBanner feedback={saveFeedback} onDismiss={dismissSaveFeedback} />

      <SettingsSearchBar
        searchQuery={searchQuery}
        activeTab={activeTab}
        onSearchChange={setSearchQuery}
        onSelectTab={handleTabChange}
      />

      <Tabs value={activeTab} onValueChange={handleTabChange} className="space-y-6">
        <SettingsTabsBar dirtyTabs={dirtyTabs} />

        <TabsContent value="general" className="space-y-4">
          <GeneralSettingsCards
            form={form}
            settings={settings}
            webhookStatus={webhookStatus}
            secretStatuses={secretStatuses}
          />
        </TabsContent>

        <TabsContent value="api" className="space-y-4">
          <SecretsOverviewCard
            settings={settings}
            arrCredentials={arrCredentials}
            pingufunkApiKeyStatus={pingufunkApiKeyStatus}
            uiAuthStatus={uiAuthStatus}
            forwardAuthStatus={forwardAuthStatus}
            webhookStatus={webhookStatus}
            secretStatuses={secretStatuses}
          />
          <ApiKeysCards
            settings={settings}
            pingufunkApiKeyStatus={pingufunkApiKeyStatus}
            uiAuthStatus={uiAuthStatus}
            forwardAuthStatus={forwardAuthStatus}
            webhookStatus={webhookStatus}
            secretStatuses={secretStatuses}
          />
        </TabsContent>

        <TabsContent value="matching" className="space-y-4">
          <MatchingCoreCard form={form} />
          <ToleranceSettingsCard form={form} settings={settings} arrCredentials={arrCredentials} />
          <SonarrMetadataCard form={form} settings={settings} arrCredentials={arrCredentials} />
          <RadarrMetadataCard form={form} settings={settings} arrCredentials={arrCredentials} />
          <InventorySyncCard form={form} settings={settings} arrCredentials={arrCredentials} />
          <LanguageSettingsCard form={form} settings={settings} arrCredentials={arrCredentials} />
        </TabsContent>

        {/* Keep YoutubeSettings mounted across tab switches so unsaved channel/mapping drafts are never lost. */}
        <TabsContent
          value="youtube"
          forceMount
          className={activeTab === "youtube" ? "space-y-4" : "hidden"}
        >
          <YoutubeSettings
            form={form}
            secretStatuses={secretStatuses}
            onDirtyChange={setYoutubeDirty}
          />
        </TabsContent>

        <TabsContent value="cache" className="space-y-4">
          <CatalogueSyncCard form={form} settings={settings} arrCredentials={arrCredentials} />
          <MetadataCacheCard form={form} />
          <EnrichmentCacheCard />
        </TabsContent>

        <TabsContent value="system" className="space-y-4">
          <SystemInfoCard
            systemInfo={systemInfo}
            systemError={systemError}
            isReadingSystem={isReadingSystem}
            onRefresh={() => void fetchSystemInfo()}
          />
          <OrphanFilesCard form={form} />
        </TabsContent>
      </Tabs>

      <StickySaveBar
        dirtyCount={dirtyKeys.length}
        isSaving={isSaving}
        disabled={!writesEnabled || form.formError(dirtyKeys)}
        onSave={() => void handleSaveAll()}
        onDiscard={() => {
          resetDraft();
          setTabSwitchNotice(null);
        }}
      />
    </div>
  );
}
