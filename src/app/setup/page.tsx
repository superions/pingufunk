"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useWritesEnabled } from "@/contexts/live-events-context";
import { useSettings } from "@/contexts/settings-context";
import { useSettingsForm } from "@/hooks/use-settings-form";
import { apiFetch } from "@/lib/api-client";
import { isDownloadPathInput } from "@/lib/download-path-input";
import { ArrSetupTabs } from "./arr-setup-tabs";
import {
  SetupDoneStep,
  SetupPathStep,
  SetupStepperNav,
  SetupWelcomeStep,
} from "./setup-steps-views";
import {
  SetupApiKeysStep,
  testProviderConnection,
  type SetupApiCheckResult,
} from "./setup-validation-step";

export default function SetupPage() {
  const router = useRouter();
  const writesEnabled = useWritesEnabled();
  const { settings, pingufunkApiKeyStatus, isLoading, updateSettings, refreshSettings } =
    useSettings();
  const form = useSettingsForm({ settings, updateSettings });
  const [currentStep, setCurrentStep] = useState(0);
  const [publicUrl, setPublicUrl] = useState<string | null>(null);
  const [isValidating, setIsValidating] = useState(false);
  const [isFinishing, setIsFinishing] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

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
  const pathIsValidNow = isDownloadPathInput(downloadPath);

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

  // Persist download.path immediately on Step 1 when modified (no-op if unchanged).
  const savePathAndContinue = async () => {
    if (!pathIsValidNow || form.isSaving) return;
    setSaveError(null);
    setPathValid(true);
    if (form.hasUnsavedChanges(["download.path"])) {
      const saved = await form.handleSave(["download.path"]);
      if (!saved) {
        setSaveError(
          "Speichern des Download-Pfads fehlgeschlagen. Bitte Eingabe prüfen und erneut versuchen."
        );
        return;
      }
    }
    setCurrentStep(2);
  };

  const finishSetup = async () => {
    if (isFinishing || !writesEnabled) return;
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

  const getBaseUrl = () => {
    if (publicUrl) return publicUrl;
    if (typeof window !== "undefined") return window.location.origin;
    return "http://localhost:6767";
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
        port: typeof window !== "undefined" ? window.location.port || "6767" : "6767",
      };
    }
  };

  // Guard against mid-wizard unmount when SettingsContext reloads after a step save.
  if (isLoading && !settings) return <p className="p-8">Einstellungen werden geladen...</p>;
  if (!settings) {
    return (
      <div className="p-8 space-y-4">
        <p role="alert" className="text-sm text-status-error">
          Einstellungen konnten nicht geladen werden. Setup bleibt unverändert.
        </p>
        <Button onClick={() => void refreshSettings()}>Erneut laden</Button>
      </div>
    );
  }

  return (
    <div className="p-4 md:p-6 lg:p-8 max-w-3xl mx-auto">
      {saveError && (
        <p role="alert" className="mb-4 text-sm text-status-error">
          {saveError}
        </p>
      )}

      <SetupStepperNav currentStep={currentStep} onSelectStep={setCurrentStep} />

      <Card>
        <CardContent className="p-6">
          {currentStep === 0 && <SetupWelcomeStep onStart={() => setCurrentStep(1)} />}

          {currentStep === 1 && (
            <SetupPathStep
              downloadPath={downloadPath}
              pathIsValidNow={pathIsValidNow}
              pathValid={pathValid}
              isValidating={isValidating}
              isSaving={form.isSaving}
              canContinue={
                pathIsValidNow &&
                !form.isSaving &&
                (!form.hasUnsavedChanges(["download.path"]) || writesEnabled)
              }
              onChangePath={(value) => {
                form.setFieldValue("download.path", value);
                setPathValid(null);
              }}
              onValidate={validatePath}
              onBack={() => setCurrentStep(0)}
              onContinue={() => void savePathAndContinue()}
            />
          )}

          {currentStep === 2 && (
            <SetupApiKeysStep
              pathValid={pathValid}
              tvdbConfigured={Boolean(settings["api.tvdb.key"])}
              tmdbConfigured={Boolean(settings["api.tmdb.key"])}
              tvdbResult={tvdbResult}
              tmdbResult={tmdbResult}
              isValidating={isValidating}
              onBack={() => setCurrentStep(1)}
              onTestApis={() => void runAllTests()}
              onContinue={() => setCurrentStep(3)}
            />
          )}

          {currentStep === 3 && (
            <div className="space-y-6">
              <div>
                <h2 className="text-xl font-bold mb-1">*arr Integration</h2>
                <p className="text-sm text-muted-foreground">
                  Füge Pingufunk als Indexer und Download-Client zu deinen *arr Apps hinzu.
                </p>
              </div>

              <ArrSetupTabs
                baseUrl={getBaseUrl()}
                hostname={getHostAndPort().hostname}
                port={getHostAndPort().port}
                pingufunkApiKeyStatus={pingufunkApiKeyStatus}
              />

              <div className="flex justify-between">
                <Button variant="outline" onClick={() => setCurrentStep(2)}>
                  <ArrowLeft className="w-4 h-4" />
                  Zurück
                </Button>
                <Button onClick={() => setCurrentStep(4)}>
                  Weiter
                  <ArrowRight className="w-4 h-4" />
                </Button>
              </div>
            </div>
          )}

          {currentStep === 4 && (
            <SetupDoneStep
              downloadPath={downloadPath}
              tvdbConfigured={Boolean(settings["api.tvdb.key"])}
              tmdbConfigured={Boolean(settings["api.tmdb.key"])}
              isFinishing={isFinishing}
              writesEnabled={writesEnabled}
              onFinish={() => void finishSetup()}
            />
          )}
        </CardContent>
      </Card>
    </div>
  );
}
