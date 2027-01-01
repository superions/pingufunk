"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useSettings } from "@/contexts/settings-context";
import { useSettingsForm } from "@/hooks/use-settings-form";
import { isDownloadPathInput } from "@/lib/download-path-input";
import { apiFetch } from "@/lib/api-client";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tv, FolderOpen, CheckCircle, ArrowRight, ArrowLeft, Check, X } from "lucide-react";
import { ArrSetupTabs } from "./arr-setup-tabs";
import {
  copyTextWithLanFallback,
  SetupApiKeysStep,
  SetupValidationStep,
  testProviderConnection,
  type SetupApiCheckResult,
} from "./setup-validation-step";

const STEPS = [
  { id: "welcome", title: "Willkommen" },
  { id: "paths", title: "Pfade" },
  { id: "api", title: "API-Keys" },
  { id: "test", title: "Prüfung" },
  { id: "arr", title: "*arr Setup" },
  { id: "done", title: "Fertig" },
];

export default function SetupPage() {
  const router = useRouter();
  const { settings, pingufunkApiKeyStatus, isLoading, updateSettings, refreshSettings } =
    useSettings();
  const form = useSettingsForm({ settings, updateSettings });
  const [currentStep, setCurrentStep] = useState(0);
  const [maxVisitedStep, setMaxVisitedStep] = useState(0);
  const goToStep = (next: number) => {
    setCurrentStep(next);
    setMaxVisitedStep((prev) => Math.max(prev, next));
  };
  const [publicUrl, setPublicUrl] = useState<string | null>(null);
  const [isValidating, setIsValidating] = useState(false);
  const [isFinishing, setIsFinishing] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<{ ok: boolean; message: string } | null>(null);

  const [pathValid, setPathValid] = useState<boolean | null>(null);
  const [tvdbResult, setTvdbResult] = useState<SetupApiCheckResult | null>(null);
  const [tmdbResult, setTmdbResult] = useState<SetupApiCheckResult | null>(null);

  useEffect(() => {
    let active = true;
    apiFetch<{ publicUrl?: unknown }>("/api/system")
      .then((data) => {
        if (active && typeof data?.publicUrl === "string" && data.publicUrl.trim()) {
          setPublicUrl(data.publicUrl.trim());
        }
      })
      .catch(() => {
        /* Fallback to window.location.origin when /api/system is unavailable. */
      });
    return () => {
      active = false;
    };
  }, []);

  const downloadPath = form.getFieldValue("download.path") || "/downloads";
  const downloadPathValid = isDownloadPathInput(downloadPath);
  const downloadPathDirty = form.hasUnsavedChanges(["download.path"]);

  const validatePath = () => {
    setPathValid(isDownloadPathInput(downloadPath));
  };

  const runAllTests = async () => {
    setIsValidating(true);
    try {
      validatePath();
      const [tvdb, tmdb] = await Promise.all([
        testProviderConnection("tvdb", Boolean(settings?.["api.tvdb.key"])),
        testProviderConnection("tmdb", Boolean(settings?.["api.tmdb.key"])),
      ]);
      setTvdbResult(tvdb);
      setTmdbResult(tmdb);
    } finally {
      setIsValidating(false);
    }
  };

  const saveAndContinue = async () => {
    if (!isDownloadPathInput(downloadPath) || form.isSaving) return;
    setSaveError(null);
    const saved = await form.handleSave(["download.path"]);
    if (saved) {
      goToStep(currentStep + 1);
    } else {
      setSaveError(
        "Speichern fehlgeschlagen. Der Schritt bleibt offen; Eingaben prüfen und erneut versuchen."
      );
    }
  };

  const finishSetup = async () => {
    if (isFinishing) return;
    setIsFinishing(true);
    setSaveError(null);
    try {
      await updateSettings({ "system.setupComplete": "true" });
      router.push("/");
    } catch {
      setSaveError("Setup-Abschluss wurde nicht gespeichert. Bitte erneut versuchen.");
    } finally {
      setIsFinishing(false);
    }
  };

  const copyToClipboard = (text: string) => {
    void copyTextWithLanFallback(text).then((copied) => {
      setCopyFeedback(
        copied
          ? { ok: true, message: "In die Zwischenablage kopiert." }
          : {
              ok: false,
              message: "Kopieren fehlgeschlagen — bitte den Wert manuell markieren und kopieren.",
            }
      );
    });
  };

  const getBaseUrl = () => {
    if (publicUrl) return publicUrl;
    if (typeof window !== "undefined") return window.location.origin;
    return "http://localhost:3000";
  };

  const getHostAndPort = () => {
    try {
      const parsed = new URL(getBaseUrl());
      return {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? "443" : "80"),
      };
    } catch {
      return {
        hostname: typeof window !== "undefined" ? window.location.hostname : "localhost",
        port: typeof window !== "undefined" ? window.location.port || "3000" : "3000",
      };
    }
  };

  if (isLoading) return <p className="p-8">Einstellungen werden geladen...</p>;
  if (!settings)
    return (
      <div className="p-8 space-y-4">
        <p role="alert">Einstellungen konnten nicht geladen werden. Setup bleibt unverändert.</p>
        <Button onClick={() => void refreshSettings()}>Erneut laden</Button>
      </div>
    );

  return (
    <div className="p-4 md:p-6 lg:p-8 max-w-3xl mx-auto">
      <h1 className="sr-only">Pingufunk Setup-Assistent</h1>
      {saveError && (
        <p role="alert" className="mb-4 text-sm text-destructive">
          {saveError}
        </p>
      )}
      <div className="mb-8">
        <nav aria-label="Setup-Schritte" className="flex items-center justify-between mb-4">
          {STEPS.map((step, index) => {
            // Never allow jumping past Step 1 with an invalid path, or past Step 2 with unsaved path edits.
            const reachable =
              index <= maxVisitedStep &&
              (index <= 1 || downloadPathValid) &&
              (index <= 2 || !downloadPathDirty);
            const isCurrent = index === currentStep;
            const isDone = index < currentStep;
            return (
              <div key={step.id} className="flex items-center">
                <button
                  type="button"
                  disabled={!reachable}
                  aria-current={isCurrent ? "step" : undefined}
                  aria-label={`Schritt ${index + 1}: ${step.title}`}
                  title={step.title}
                  onClick={() => reachable && goToStep(index)}
                  className={`w-8 h-8 rounded-full flex items-center justify-center text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    index <= currentStep
                      ? "bg-primary text-primary-foreground"
                      : reachable
                        ? "bg-secondary text-secondary-foreground hover:bg-secondary/80"
                        : "bg-muted text-muted-foreground cursor-not-allowed"
                  }`}
                >
                  {isDone ? <Check className="w-4 h-4" /> : index + 1}
                </button>
                {index < STEPS.length - 1 && (
                  <div
                    className={`h-0.5 w-8 sm:w-16 mx-1 ${
                      index < currentStep ? "bg-primary" : "bg-muted"
                    }`}
                  />
                )}
              </div>
            );
          })}
        </nav>
        <p className="text-center text-sm text-muted-foreground">
          Schritt {currentStep + 1} von {STEPS.length}: {STEPS[currentStep].title}
        </p>
      </div>

      <Card>
        <CardContent className="p-6">
          {currentStep === 0 && (
            <div className="text-center py-8">
              <div className="w-16 h-16 bg-primary/10 rounded-full flex items-center justify-center mx-auto mb-4">
                <Tv className="w-8 h-8 text-primary" />
              </div>
              <h2 className="text-2xl font-bold mb-2">Willkommen bei Pingufunk</h2>
              <p className="text-muted-foreground mb-6 max-w-md mx-auto">
                Pingufunk indiziert Inhalte aus deutschen Mediatheken und macht sie für Sonarr und
                Radarr verfügbar. Dieser Assistent hilft dir bei der Einrichtung.
              </p>
              <Button onClick={() => goToStep(1)} size="lg">
                Los geht&apos;s
                <ArrowRight className="w-4 h-4 ml-2" />
              </Button>
            </div>
          )}

          {currentStep === 1 && (
            <div className="space-y-6">
              <div className="flex items-center gap-3 mb-4">
                <FolderOpen className="w-6 h-6 text-primary" />
                <div>
                  <h2 className="text-xl font-bold">Download-Pfad</h2>
                  <p className="text-sm text-muted-foreground">
                    Wo sollen die Downloads gespeichert werden?
                  </p>
                </div>
              </div>

              <div>
                <label htmlFor="setup-download-path" className="sr-only">
                  Download-Pfad
                </label>
                <Input
                  id="setup-download-path"
                  value={downloadPath}
                  onChange={(e) => {
                    form.setFieldValue("download.path", e.target.value);
                    setPathValid(null);
                    setMaxVisitedStep((prev) => Math.min(prev, 2));
                  }}
                  placeholder="/downloads"
                />
                <p className="text-xs text-muted-foreground mt-1">
                  Prüft lokale Pfadsyntax ohne URL oder Steuerzeichen; Existenz und Schreibrechte
                  des Mounts werden nicht geprüft.
                </p>
              </div>

              {pathValid !== null && (
                <Badge variant={pathValid ? "default" : "destructive"}>
                  {pathValid ? <Check className="w-3 h-3 mr-1" /> : <X className="w-3 h-3 mr-1" />}
                  {pathValid ? "Pfadsyntax gültig" : "Ungültige Pfadeingabe"}
                </Badge>
              )}

              <div className="flex justify-between">
                <Button variant="outline" onClick={() => goToStep(0)}>
                  <ArrowLeft className="w-4 h-4 mr-2" />
                  Zurück
                </Button>
                <div className="flex gap-2">
                  <Button variant="outline" onClick={validatePath} disabled={isValidating}>
                    Eingabe prüfen
                  </Button>
                  <Button onClick={() => goToStep(2)} disabled={!isDownloadPathInput(downloadPath)}>
                    Weiter
                    <ArrowRight className="w-4 h-4 ml-2" />
                  </Button>
                </div>
              </div>
            </div>
          )}

          {currentStep === 2 && (
            <SetupApiKeysStep
              tvdbConfigured={Boolean(settings["api.tvdb.key"])}
              tmdbConfigured={Boolean(settings["api.tmdb.key"])}
              tvdbResult={tvdbResult}
              tmdbResult={tmdbResult}
              isValidating={isValidating}
              isSaving={form.isSaving}
              onBack={() => goToStep(1)}
              onTestApis={() => void runAllTests()}
              onSaveAndContinue={() => void saveAndContinue()}
            />
          )}

          {currentStep === 3 && (
            <SetupValidationStep
              pathValid={pathValid}
              tvdbResult={tvdbResult}
              tmdbResult={tmdbResult}
              isValidating={isValidating}
              onRunTests={() => void runAllTests()}
              onBack={() => goToStep(2)}
              onNext={() => goToStep(4)}
            />
          )}

          {currentStep === 4 && (
            <div className="space-y-6">
              <div>
                <h2 className="text-xl font-bold mb-2">*arr Integration</h2>
                <p className="text-sm text-muted-foreground">
                  Füge Pingufunk als Indexer zu deinen *arr Apps hinzu
                </p>
              </div>

              {copyFeedback &&
                (copyFeedback.ok ? (
                  <output className="block text-xs text-emerald-600 dark:text-emerald-400">
                    {copyFeedback.message}
                  </output>
                ) : (
                  <p role="alert" className="text-xs text-destructive">
                    {copyFeedback.message}
                  </p>
                ))}

              <ArrSetupTabs
                baseUrl={getBaseUrl()}
                hostname={getHostAndPort().hostname}
                port={getHostAndPort().port}
                pingufunkApiKeyStatus={pingufunkApiKeyStatus}
                onCopy={copyToClipboard}
              />

              <div className="flex justify-between">
                <Button variant="outline" onClick={() => goToStep(3)}>
                  <ArrowLeft className="w-4 h-4 mr-2" />
                  Zurück
                </Button>
                <Button onClick={() => goToStep(5)}>
                  Weiter
                  <ArrowRight className="w-4 h-4 ml-2" />
                </Button>
              </div>
            </div>
          )}

          {currentStep === 5 && (
            <div className="text-center py-8">
              <div className="w-16 h-16 bg-green-500/10 rounded-full flex items-center justify-center mx-auto mb-4">
                <CheckCircle className="w-8 h-8 text-green-500" />
              </div>
              <h2 className="text-2xl font-bold mb-2">Setup abgeschlossen!</h2>
              <p className="text-muted-foreground mb-6 max-w-md mx-auto">
                Pingufunk ist jetzt eingerichtet. Du kannst die Einstellungen jederzeit unter
                &quot;Einstellungen&quot; anpassen.
              </p>

              <div className="bg-muted p-4 rounded-lg text-left mb-6 max-w-sm mx-auto">
                <h3 className="font-medium mb-2">Zusammenfassung:</h3>
                <ul className="text-sm space-y-1 text-muted-foreground">
                  <li>Download-Pfad: {downloadPath}</li>
                  <li>TVDB: {settings["api.tvdb.key"] ? "Konfiguriert" : "Nicht konfiguriert"}</li>
                  <li>TMDB: {settings["api.tmdb.key"] ? "Konfiguriert" : "Nicht konfiguriert"}</li>
                </ul>
              </div>

              <Button onClick={() => void finishSetup()} size="lg" disabled={isFinishing}>
                Zum Dashboard
                <ArrowRight className="w-4 h-4 ml-2" />
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
