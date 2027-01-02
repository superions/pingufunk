"use client";

import { useEffect, useRef, useState } from "react";
import { useSettings } from "@/contexts/settings-context";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Settings,
  Key,
  Sliders,
  Database,
  Info,
  Loader2,
  RotateCcw,
  Save,
  Trash2,
} from "lucide-react";
import { useSettingsForm } from "@/hooks/use-settings-form";
import { YoutubeSettings } from "./youtube-settings";
import { GeneralSettingsCards } from "./general-settings-cards";
import { ApiKeysCards } from "./api-keys-card";
import { SystemInfoCard } from "./system-info-card";
import { SettingsSaveBanner } from "./settings-save-banner";
import { OrphanFilesCard } from "./orphan-files-card";
import { EnrichmentCacheCard } from "./enrichment-cache-card";
import { ProvidersStatusCard } from "./providers-status-card";
import {
  CatalogueSyncCard,
  ToleranceSettingsCard,
  SonarrMetadataCard,
  RadarrMetadataCard,
  InventorySyncCard,
  LanguageSettingsCard,
} from "./matching-settings-cards";
import { parseSystemInformation, type SystemInformation } from "@/lib/system-information";
import { apiFetch } from "@/lib/api-client";

export default function SettingsPage() {
  const {
    settings,
    isLoading,
    error,
    invalidKeys,
    invalidCredentials,
    arrCredentials,
    pingufunkApiKeyStatus,
    uiAuthStatus,
    webhookStatus,
    youtubeCookiesStatus,
    writesEnabled,
    updateSettings,
    resetSetting,
    refreshSettings,
  } = useSettings();
  const form = useSettingsForm({ settings, updateSettings, resetSetting });
  const {
    dirtyKeys,
    getFieldValue,
    setFieldValue,
    handleSave,
    handleResetKey,
    canResetKey,
    isSaving,
    saveFeedback,
    dismissSaveFeedback,
    resetDraft,
  } = form;
  const hasAnyUnsavedChanges = dirtyKeys.length > 0;

  useEffect(() => {
    if (!hasAnyUnsavedChanges) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [hasAnyUnsavedChanges]);
  const refreshing = useRef(false);
  const handleRefresh = async () => {
    if (refreshing.current || isSaving) return;
    refreshing.current = true;
    const draftSnapshot = { ...form.formState };
    try {
      const reloaded = await refreshSettings();
      if (reloaded !== false) resetDraft(draftSnapshot);
    } finally {
      refreshing.current = false;
    }
  };
  const [activeTab, setActiveTab] = useState("general");
  const [youtubeMounted, setYoutubeMounted] = useState(false);
  const [isClearing, setIsClearing] = useState(false);
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [clearResult, setClearResult] = useState({ show: false, success: false, message: "" });
  const [systemInfo, setSystemInfo] = useState<SystemInformation | null>(null);
  const [systemError, setSystemError] = useState<string | null>(null);
  const [isReadingSystem, setIsReadingSystem] = useState(false);
  const systemGeneration = useRef(0);

  // Fetch system info when System tab is viewed
  const fetchSystemInfo = async () => {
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
  };

  const handleClearCache = async () => {
    setShowClearConfirm(false);
    setIsClearing(true);
    try {
      const data = await apiFetch<{ success?: boolean }>("/api/cache", { method: "DELETE" });

      if (data?.success) {
        setClearResult({
          show: true,
          success: true,
          message:
            "Temporäre Such- und Metadaten-Caches geleert; historische Datenbankzeilen bleiben erhalten.",
        });
      } else {
        setClearResult({
          show: true,
          success: false,
          message: "Fehler beim Leeren des Caches.",
        });
      }
    } catch {
      setClearResult({
        show: true,
        success: false,
        message: "Fehler beim Leeren des Caches.",
      });
    } finally {
      setIsClearing(false);
    }
  };

  if (isLoading && !settings) {
    return (
      <div className="p-4 md:p-6 lg:p-8 flex items-center justify-center">
        <Loader2 className="w-6 h-6 animate-spin" />
      </div>
    );
  }

  if (!settings) {
    return (
      <div className="p-8 space-y-4">
        <p role="alert">
          Einstellungen konnten nicht geladen werden. Es werden keine Ersatzwerte gespeichert.
        </p>
        <Button onClick={() => void refreshSettings()}>Erneut laden</Button>
      </div>
    );
  }

  return (
    <div className="p-4 md:p-6 lg:p-8 max-w-4xl mx-auto space-y-6">
      {/* Header */}
      <div>
        <h1 className="text-2xl font-bold">Einstellungen</h1>
        <p className="text-muted-foreground text-sm">Konfiguriere Pingufunk</p>
      </div>

      {invalidKeys.length > 0 && (
        <div
          role="alert"
          className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 space-y-2 text-sm text-destructive"
        >
          <p>
            Ungültiger gespeicherter Stand: {invalidKeys.join(", ")}. Die Daten bleiben erhalten.
            Betroffene Werte ausdrücklich korrigieren oder auf Produktdefault zurücksetzen; Matching
            verwendet keine stillen Ersatzregeln.
          </p>
          {canResetKey && (
            <div className="flex flex-wrap gap-2">
              {invalidKeys.map((key) => (
                <Button
                  key={key}
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={isSaving}
                  onClick={() => void handleResetKey(key)}
                >
                  <RotateCcw className="w-3.5 h-3.5 mr-1.5" />
                  {key} zurücksetzen
                </Button>
              ))}
            </div>
          )}
        </div>
      )}
      {error && !saveFeedback?.error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          variant="outline"
          onClick={() => void handleRefresh()}
          aria-disabled={isSaving || isLoading}
          aria-busy={isLoading}
        >
          Gespeicherten Stand neu laden
        </Button>
        {hasAnyUnsavedChanges && (
          <Badge
            variant="outline"
            className="border-amber-500/60 bg-amber-500/10 text-amber-800 dark:text-amber-300"
          >
            {dirtyKeys.length === 1
              ? "1 ungespeicherte Änderung"
              : `${dirtyKeys.length} ungespeicherte Änderungen`}
          </Badge>
        )}
      </div>
      <SettingsSaveBanner feedback={saveFeedback} onDismiss={dismissSaveFeedback} />

      {/* Tabs */}
      <Card>
        <CardContent className="p-6">
          <Tabs
            value={activeTab}
            onValueChange={(value) => {
              setActiveTab(value);
              if (value === "youtube") setYoutubeMounted(true);
              if (value === "system") void fetchSystemInfo();
            }}
          >
            <TabsList className="grid w-full grid-cols-6 mb-6">
              <TabsTrigger value="general" className="flex items-center gap-2">
                <Settings className="w-4 h-4" />
                <span className="hidden sm:inline">Allgemein</span>
              </TabsTrigger>
              <TabsTrigger value="api" className="flex items-center gap-2">
                <Key className="w-4 h-4" />
                <span className="hidden sm:inline">API-Keys</span>
              </TabsTrigger>
              <TabsTrigger value="matching" className="flex items-center gap-2">
                <Sliders className="w-4 h-4" />
                <span className="hidden sm:inline">Matching</span>
              </TabsTrigger>
              <TabsTrigger value="youtube">YouTube</TabsTrigger>
              <TabsTrigger value="cache" className="flex items-center gap-2">
                <Database className="w-4 h-4" />
                <span className="hidden sm:inline">Cache</span>
              </TabsTrigger>
              <TabsTrigger value="system" className="flex items-center gap-2">
                <Info className="w-4 h-4" />
                <span className="hidden sm:inline">System</span>
              </TabsTrigger>
            </TabsList>

            <TabsContent
              value="youtube"
              forceMount={youtubeMounted ? true : undefined}
              hidden={activeTab !== "youtube"}
              className="data-[state=inactive]:hidden"
            >
              {youtubeMounted ? <YoutubeSettings /> : null}
            </TabsContent>

            {/* General Tab */}
            <TabsContent value="general" className="space-y-4">
              <GeneralSettingsCards
                form={form}
                settings={settings}
                webhookStatus={webhookStatus}
                youtubeCookiesStatus={youtubeCookiesStatus}
                invalidCredentials={invalidCredentials}
              />
            </TabsContent>

            {/* API Keys Tab */}
            <TabsContent value="api" className="space-y-4">
              <ApiKeysCards
                settings={settings}
                pingufunkApiKeyStatus={pingufunkApiKeyStatus}
                uiAuthStatus={uiAuthStatus}
                webhookStatus={webhookStatus}
                writesEnabled={writesEnabled}
                invalidCredentials={invalidCredentials}
              />
            </TabsContent>

            {/* Matching Tab */}
            <TabsContent value="matching" className="space-y-4">
              <Card>
                <CardHeader>
                  <CardTitle>Matching-Einstellungen</CardTitle>
                  <CardDescription>Konfiguriere wie Shows abgeglichen werden</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div>
                    <label htmlFor="matching-strategy" className="text-sm font-medium">
                      Matching-Strategie
                    </label>
                    <select
                      id="matching-strategy"
                      value={getFieldValue("matching.strategy")}
                      onChange={(e) => setFieldValue("matching.strategy", e.target.value)}
                      className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                    >
                      <option value="fuzzy">Fuzzy (flexibel)</option>
                      <option value="strict">Strict (exakt)</option>
                    </select>
                    <p className="text-xs text-muted-foreground mt-1">
                      Fuzzy: Erlaubt ähnliche Titel-Matches. Strict: Nur exakte Übereinstimmungen.
                    </p>
                  </div>
                  <div>
                    <label htmlFor="matching-threshold" className="text-sm font-medium">
                      Schwellwert
                    </label>
                    <Input
                      id="matching-threshold"
                      type="number"
                      min="0"
                      max="1"
                      step="0.1"
                      value={getFieldValue("matching.threshold")}
                      onChange={(e) => setFieldValue("matching.threshold", e.target.value)}
                      className="mt-1"
                    />
                    <p className="text-xs text-muted-foreground mt-1">
                      0.0 = sehr locker, 1.0 = exakte Übereinstimmung
                    </p>
                  </div>
                  <div>
                    <label htmlFor="matching-min-duration" className="text-sm font-medium">
                      Mindestdauer (Sekunden)
                    </label>
                    <Input
                      id="matching-min-duration"
                      type="number"
                      value={getFieldValue("matching.minDuration")}
                      onChange={(e) => setFieldValue("matching.minDuration", e.target.value)}
                      className="mt-1"
                    />
                    <p className="text-xs text-muted-foreground mt-1">
                      Ignoriere Videos kürzer als diese Dauer
                    </p>
                  </div>
                  <Button
                    onClick={() =>
                      void handleSave([
                        "matching.strategy",
                        "matching.threshold",
                        "matching.minDuration",
                      ])
                    }
                    aria-disabled={isSaving}
                    aria-busy={isSaving}
                  >
                    {isSaving ? (
                      <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                    ) : (
                      <Save className="w-4 h-4 mr-2" />
                    )}
                    Speichern
                  </Button>
                </CardContent>
              </Card>

              <ToleranceSettingsCard
                form={form}
                settings={settings}
                arrCredentials={arrCredentials}
              />

              <SonarrMetadataCard form={form} settings={settings} arrCredentials={arrCredentials} />

              <RadarrMetadataCard form={form} settings={settings} arrCredentials={arrCredentials} />

              <InventorySyncCard form={form} settings={settings} arrCredentials={arrCredentials} />

              <LanguageSettingsCard
                form={form}
                settings={settings}
                arrCredentials={arrCredentials}
              />
            </TabsContent>

            {/* Cache & Catalogue Tab */}
            <TabsContent value="cache" className="space-y-4">
              <CatalogueSyncCard form={form} settings={settings} arrCredentials={arrCredentials} />

              <Card>
                <CardHeader>
                  <CardTitle>Metadaten-Cache</CardTitle>
                  <CardDescription>
                    Bestimmt, wie lange geladene Serien- und Film-Metadaten (TVDB/TMDB) im lokalen
                    Cache zwischengespeichert werden.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div>
                    <label htmlFor="cache-ttl-metadata" className="text-sm font-medium">
                      Metadaten-Cache (Sekunden)
                    </label>
                    <Input
                      id="cache-ttl-metadata"
                      type="number"
                      value={getFieldValue("cache.ttl.metadata")}
                      onChange={(e) => setFieldValue("cache.ttl.metadata", e.target.value)}
                      className="mt-1"
                    />
                    <p className="text-xs text-muted-foreground mt-1">
                      Wie lange Show-Informationen (Episodenlisten, Titel) gespeichert werden.
                      Standard: 86400 (24 Stunden). Diese Daten ändern sich selten.
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      onClick={() => void handleSave(["cache.ttl.metadata"])}
                      aria-disabled={isSaving}
                      aria-busy={isSaving}
                    >
                      {isSaving ? (
                        <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                      ) : (
                        <Save className="w-4 h-4 mr-2" />
                      )}
                      Speichern
                    </Button>
                    {canResetKey && (
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => void handleResetKey("cache.ttl.metadata")}
                        disabled={isSaving}
                      >
                        <RotateCcw className="w-4 h-4 mr-1.5" />
                        Standard (86400 s)
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      onClick={() => setShowClearConfirm(true)}
                      disabled={isClearing}
                    >
                      {isClearing ? (
                        <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                      ) : (
                        <Trash2 className="w-4 h-4 mr-2" />
                      )}
                      {isClearing ? "Wird geleert..." : "Cache leeren"}
                    </Button>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Tipp: &quot;Cache leeren&quot; erneuert die temporären Caches bei der nächsten
                    Anfrage.
                  </p>
                </CardContent>
              </Card>

              <EnrichmentCacheCard />
            </TabsContent>

            {/* System Tab */}
            <TabsContent value="system" className="space-y-4">
              <SystemInfoCard
                systemInfo={systemInfo}
                systemError={systemError}
                isReadingSystem={isReadingSystem}
                onRefresh={() => void fetchSystemInfo()}
                onSettingsRestored={handleRefresh}
              />
              <ProvidersStatusCard />
              <OrphanFilesCard />
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>

      {/* Clear Cache Confirmation Dialog */}
      <AlertDialog open={showClearConfirm} onOpenChange={setShowClearConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cache leeren?</AlertDialogTitle>
            <AlertDialogDescription>
              Nur temporäre Such- und Metadaten-Caches werden geleert. Historische
              Serien-/Episodenzeilen in der Datenbank bleiben erhalten.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Abbrechen</AlertDialogCancel>
            <AlertDialogAction onClick={() => void handleClearCache()}>
              Cache leeren
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Clear Cache Result Dialog */}
      <AlertDialog
        open={clearResult.show}
        onOpenChange={(open) => setClearResult({ ...clearResult, show: open })}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{clearResult.success ? "Cache geleert" : "Fehler"}</AlertDialogTitle>
            <AlertDialogDescription>{clearResult.message}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogAction>OK</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
