"use client";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Loader2, Save } from "lucide-react";
import { ConnectionTestButton } from "@/components/shared/connection-test-button";
import { useWritesEnabled } from "@/contexts/live-events-context";
import type { useSettings } from "@/contexts/settings-context";
import type { useSettingsForm } from "@/hooks/use-settings-form";
import {
  normalizeSetting,
  SETTING_DEFINITIONS,
  type WritableSettingKey,
} from "@/lib/settings-schema";

const CREDENTIAL_STATUS_LABELS: Record<
  ReturnType<typeof useSettings>["arrCredentials"]["sonarr"],
  string
> = {
  present: "vorhanden (verborgen)",
  missing: "fehlend",
  invalid: "ungültige serverseitige Konfiguration",
  unknown: "unbekannt",
};

interface ArrNumericFieldSpec {
  key: WritableSettingKey;
  id: string;
  label: string;
  min: number;
  max: number;
  help: string;
}

interface ArrIntegrationCardSpec {
  target: "sonarr" | "radarr";
  title: string;
  description: string;
  enabledLabel: string;
  enabledKey: WritableSettingKey;
  urlKey: WritableSettingKey;
  urlId: string;
  urlLabel: string;
  urlHelp: string;
  envVarName: string;
  numericFields: readonly ArrNumericFieldSpec[];
  tagFilterKey: WritableSettingKey;
  tagFilterId: string;
  tagFilterHelp: string;
  cutoffId: string;
  saveLabel: string;
  saveNote: string;
}

const ARR_CARD_SPECS: Record<"sonarr" | "radarr", ArrIntegrationCardSpec> = {
  sonarr: {
    target: "sonarr",
    title: "Optionale Sonarr-Metadaten",
    description:
      "Ergänzt fehlende Episoden aus einer Sonarr-Instanz, ohne vorhandene Metadaten zu ersetzen. Kein zusätzliches TVDB-/TMDB-Konto erforderlich.",
    enabledLabel: "Sonarr-Ergänzung aktivieren",
    enabledKey: "integration.sonarr.enabled",
    urlKey: "integration.sonarr.url",
    urlId: "sonarr-url",
    urlLabel: "Sonarr-Basis-URL",
    urlHelp: "HTTP(S), optional mit Unterpfad. Keine Zugangsdaten oder API-Keys in der URL.",
    envVarName: "PINGUFUNK_SONARR_API_KEY",
    numericFields: [
      {
        key: "integration.sonarr.windowDays",
        id: "sonarr-window",
        label: "RSS-Aktualitätsfenster (Tage)",
        min: SETTING_DEFINITIONS["integration.sonarr.windowDays"].min,
        max: SETTING_DEFINITIONS["integration.sonarr.windowDays"].max,
        help: "1–90 Tage; nur überwachte Serien. Snapshots sind zeit- und mengenbegrenzt.",
      },
      {
        key: "integration.sonarr.inventoryMaxMiB",
        id: "sonarr-inventory",
        label: "Maximales Sonarr-Inventar (MiB)",
        min: SETTING_DEFINITIONS["integration.sonarr.inventoryMaxMiB"].min,
        max: SETTING_DEFINITIONS["integration.sonarr.inventoryMaxMiB"].max,
        help: "1–64 MiB; Produktdefault 16 MiB. Obergrenze für die Serien-API-Antwort großer Bibliotheken.",
      },
    ],
    tagFilterKey: "integration.sonarr.tagFilter",
    tagFilterId: "sonarr-tag-filter",
    tagFilterHelp:
      "Optional kommagetrennte Sonarr-Tags (z. B. mediathek, deutsch). Leer = alle überwachten Serien.",
    cutoffId: "sonarr-cutoff-unmet",
    saveLabel: "Sonarr-Einstellungen speichern",
    saveNote: "Speichern führt keine Sonarr-Abfrage aus.",
  },
  radarr: {
    target: "radarr",
    title: "Optionale Radarr-Metadaten",
    description:
      "Ergänzt belegte Filmidentität aus einer Radarr-Instanz. Keine zweite Suchroute; ausschließlich lesende API-Anbindung.",
    enabledLabel: "Radarr-Ergänzung aktivieren",
    enabledKey: "integration.radarr.enabled",
    urlKey: "integration.radarr.url",
    urlId: "radarr-url",
    urlLabel: "Radarr-Basis-URL",
    urlHelp: "HTTP(S), optional mit Unterpfad. Keine Zugangsdaten, API-Keys, Query oder Fragment.",
    envVarName: "PINGUFUNK_RADARR_API_KEY",
    numericFields: [
      {
        key: "integration.radarr.inventoryMaxMiB",
        id: "radarr-inventory",
        label: "Maximales Radarr-Inventar (MiB)",
        min: SETTING_DEFINITIONS["integration.radarr.inventoryMaxMiB"].min,
        max: SETTING_DEFINITIONS["integration.radarr.inventoryMaxMiB"].max,
        help: "1–64 MiB; Produktdefault 10 MiB. Obergrenze für die API-Antwort, keine Anzahl von Filmen.",
      },
    ],
    tagFilterKey: "integration.radarr.tagFilter",
    tagFilterId: "radarr-tag-filter",
    tagFilterHelp:
      "Optional kommagetrennte Radarr-Tags (z. B. mediathek, kino). Leer = alle überwachten Filme.",
    cutoffId: "radarr-cutoff-unmet",
    saveLabel: "Radarr-Einstellungen speichern",
    saveNote: "Speichern führt keine Radarr-Abfrage aus.",
  },
};

export function ArrIntegrationCard({
  target,
  form,
  credentialStatus,
}: {
  target: "sonarr" | "radarr";
  form: ReturnType<typeof useSettingsForm>;
  credentialStatus: ReturnType<typeof useSettings>["arrCredentials"]["sonarr"];
}) {
  const writesEnabled = useWritesEnabled();
  const spec = ARR_CARD_SPECS[target];
  const { getFieldValue, setFieldValue, handleSave, isSaving, hasUnsavedChanges } = form;
  const formError = target === "sonarr" ? form.sonarrFormError : form.radarrFormError;
  const managedKeys: WritableSettingKey[] = [
    spec.enabledKey,
    spec.urlKey,
    ...spec.numericFields.map((field) => field.key),
    spec.tagFilterKey,
    "inventory.includeCutoffUnmet",
  ];
  const dirty = hasUnsavedChanges(managedKeys);
  const urlValue = getFieldValue(spec.urlKey);
  const enabledValue = getFieldValue(spec.enabledKey) === "true";
  const urlInvalid =
    normalizeSetting(spec.urlKey, urlValue) === null || (enabledValue && !urlValue.trim());
  const tagFilterValue = getFieldValue(spec.tagFilterKey);
  const tagFilterInvalid = normalizeSetting(spec.tagFilterKey, tagFilterValue) === null;

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
        <div>
          <CardTitle as="h2">{spec.title}</CardTitle>
          <CardDescription>{spec.description}</CardDescription>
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
        <label className="flex items-center gap-3">
          <input
            type="checkbox"
            checked={getFieldValue(spec.enabledKey) === "true"}
            onChange={(event) => setFieldValue(spec.enabledKey, String(event.target.checked))}
            className="h-4 w-4 rounded border-input"
          />
          <span className="text-sm font-medium">{spec.enabledLabel}</span>
        </label>
        <div>
          <label htmlFor={spec.urlId} className="text-sm font-medium">
            {spec.urlLabel}
          </label>
          <Input
            id={spec.urlId}
            type="url"
            value={urlValue}
            aria-invalid={urlInvalid}
            onChange={(event) => setFieldValue(spec.urlKey, event.target.value)}
            className="mt-1"
          />
          <p className="text-xs text-muted-foreground mt-1">{spec.urlHelp}</p>
        </div>
        <p className="text-xs text-muted-foreground">
          API-Key ausschließlich serverseitig über <code>{spec.envVarName}</code> oder{" "}
          <code>{`${spec.envVarName}_FILE`}</code> konfigurieren. Status:{" "}
          {CREDENTIAL_STATUS_LABELS[credentialStatus]}. {spec.saveNote}
        </p>
        <div
          className={
            spec.numericFields.length > 1 ? "grid grid-cols-1 md:grid-cols-2 gap-4" : "space-y-4"
          }
        >
          {spec.numericFields.map((field) => {
            const value = getFieldValue(field.key);
            const invalid = normalizeSetting(field.key, value) === null;
            return (
              <div key={field.key}>
                <label htmlFor={field.id} className="text-sm font-medium">
                  {field.label}
                </label>
                <Input
                  id={field.id}
                  type="number"
                  min={field.min}
                  max={field.max}
                  step="1"
                  value={value}
                  aria-invalid={invalid}
                  onChange={(event) => setFieldValue(field.key, event.target.value)}
                  className="mt-1"
                />
                <p className="text-xs text-muted-foreground mt-1">{field.help}</p>
              </div>
            );
          })}
        </div>
        <div>
          <label htmlFor={spec.tagFilterId} className="text-sm font-medium">
            Tag-Filter (optional)
          </label>
          <Input
            id={spec.tagFilterId}
            type="text"
            placeholder="z. B. mediathek, deutsch"
            value={tagFilterValue}
            aria-invalid={tagFilterInvalid}
            onChange={(event) => setFieldValue(spec.tagFilterKey, event.target.value)}
            className="mt-1"
          />
          <p className="text-xs text-muted-foreground mt-1">{spec.tagFilterHelp}</p>
        </div>
        <label
          htmlFor={spec.cutoffId}
          aria-label="Cutoff-Upgrades einbeziehen"
          className="flex items-start gap-3 rounded-md border p-3"
        >
          <input
            id={spec.cutoffId}
            type="checkbox"
            checked={getFieldValue("inventory.includeCutoffUnmet") === "true"}
            onChange={(event) =>
              setFieldValue("inventory.includeCutoffUnmet", String(event.target.checked))
            }
            className="mt-1 h-4 w-4 rounded border-input"
          />
          <span className="space-y-0.5">
            <span className="block text-sm font-medium">
              Cutoff-Upgrades einbeziehen (gemeinsame Bestandsoption)
            </span>
            <span className="block text-xs text-muted-foreground">
              Berücksichtigt zusätzlich bereits vorhandene Dateien unterhalb des Arr-Qualitäts- oder
              Sprach-Cutoffs (z. B. 720p→1080p oder EN→DE) in Bestand, RSS und Warmup.
            </span>
          </span>
        </label>
        <div className="flex flex-wrap items-start gap-3">
          <Button
            onClick={() => void handleSave(managedKeys)}
            disabled={formError !== null || !writesEnabled}
            aria-disabled={isSaving || !writesEnabled}
            aria-busy={isSaving}
            title={!writesEnabled ? "Im Wartungsmodus deaktiviert" : undefined}
          >
            {isSaving ? (
              <Loader2 className="w-4 h-4 mr-2 animate-spin" />
            ) : (
              <Save className="w-4 h-4 mr-2" />
            )}
            {spec.saveLabel}
          </Button>
          <ConnectionTestButton target={spec.target} hasUnsavedChanges={dirty} />
        </div>
        {formError && (
          <p role="alert" className="text-sm text-destructive">
            {formError}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
