"use client";

import { Loader2, Save } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { useWritesEnabled } from "@/contexts/live-events-context";
import type { useSettingsForm } from "@/hooks/use-settings-form";
import { normalizeSetting, SETTING_DEFINITIONS } from "@/lib/settings-schema";
import { ResetSettingButton } from "./reset-setting-button";

const CORE_MATCHING_KEYS = [
  "matching.strategy",
  "matching.threshold",
  "matching.minDuration",
] as const;

/** Core matching strategy, fuzzy threshold, and minimum duration card with live `normalizeSetting` validation. */
export function MatchingCoreCard({ form }: { form: ReturnType<typeof useSettingsForm> }) {
  const writesEnabled = useWritesEnabled();
  const { getFieldValue, setFieldValue, handleSave, hasUnsavedChanges, isSaving } = form;
  const thresholdInvalid =
    normalizeSetting("matching.threshold", getFieldValue("matching.threshold")) === null;
  const minDurationInvalid =
    normalizeSetting("matching.minDuration", getFieldValue("matching.minDuration")) === null;
  const hasError = thresholdInvalid || minDurationInvalid;
  const dirty = hasUnsavedChanges(CORE_MATCHING_KEYS);

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
        <div>
          <CardTitle as="h2">Matching-Einstellungen</CardTitle>
          <CardDescription>Konfiguriere wie Shows und Episoden abgeglichen werden</CardDescription>
        </div>
        {dirty && (
          <Badge
            variant="outline"
            className="border-status-warning-border bg-status-warning-surface text-status-warning"
          >
            Ungespeichert
          </Badge>
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        <div>
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="matching-strategy" className="text-sm font-medium">
              Matching-Strategie
            </label>
            <ResetSettingButton
              form={form}
              settingKey="matching.strategy"
              label="Matching-Strategie"
            />
          </div>
          <Select
            id="matching-strategy"
            value={getFieldValue("matching.strategy")}
            onChange={(e) => setFieldValue("matching.strategy", e.target.value)}
            className="mt-1"
          >
            <option value="fuzzy">Fuzzy (flexibel)</option>
            <option value="strict">Strict (exakt)</option>
          </Select>
          <p className="text-xs text-muted-foreground mt-1">
            Fuzzy: Erlaubt ähnliche Titel-Matches. Strict: Nur exakte Übereinstimmungen.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="matching-threshold" className="text-sm font-medium">
                Schwellwert
              </label>
              <ResetSettingButton form={form} settingKey="matching.threshold" label="Schwellwert" />
            </div>
            <Input
              id="matching-threshold"
              type="number"
              min={SETTING_DEFINITIONS["matching.threshold"].min}
              max={SETTING_DEFINITIONS["matching.threshold"].max}
              step="0.05"
              value={getFieldValue("matching.threshold")}
              aria-invalid={thresholdInvalid}
              onChange={(e) => setFieldValue("matching.threshold", e.target.value)}
              className="mt-1 tabular-nums"
            />
            <p className="text-xs text-muted-foreground mt-1">
              0.0 = sehr locker, 1.0 = exakte Übereinstimmung (Standard: 0.7)
            </p>
            {thresholdInvalid && (
              <p role="alert" className="text-xs text-status-error mt-1">
                Bitte eine Zahl zwischen 0 und 1 eingeben.
              </p>
            )}
          </div>

          <div>
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="matching-min-duration" className="text-sm font-medium">
                Mindestdauer (Sekunden)
              </label>
              <ResetSettingButton
                form={form}
                settingKey="matching.minDuration"
                label="Mindestdauer"
              />
            </div>
            <Input
              id="matching-min-duration"
              type="number"
              min={SETTING_DEFINITIONS["matching.minDuration"].min}
              max={SETTING_DEFINITIONS["matching.minDuration"].max}
              step="1"
              value={getFieldValue("matching.minDuration")}
              aria-invalid={minDurationInvalid}
              onChange={(e) => setFieldValue("matching.minDuration", e.target.value)}
              className="mt-1 tabular-nums"
            />
            <p className="text-xs text-muted-foreground mt-1">
              Ignoriere Videos kürzer als diese Dauer (Standard: 300 s).
            </p>
            {minDurationInvalid && (
              <p role="alert" className="text-xs text-status-error mt-1">
                Bitte eine gültige ganze Zahl in Sekunden eingeben.
              </p>
            )}
          </div>
        </div>

        <Button
          onClick={() => void handleSave([...CORE_MATCHING_KEYS])}
          disabled={hasError || !writesEnabled}
          aria-disabled={isSaving || hasError || !writesEnabled}
          aria-busy={isSaving}
          title={!writesEnabled ? "Im Wartungsmodus deaktiviert" : undefined}
        >
          {isSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          Speichern
        </Button>
      </CardContent>
    </Card>
  );
}
