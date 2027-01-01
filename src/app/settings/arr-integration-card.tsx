"use client";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Loader2, Save } from "lucide-react";
import { ConnectionTestButton } from "@/components/shared/connection-test-button";
import type { useSettings } from "@/contexts/settings-context";
import type { useSettingsForm } from "@/hooks/use-settings-form";
import { SETTING_DEFINITIONS, type WritableSettingKey } from "@/lib/settings-schema";

const CREDENTIAL_STATUS_LABELS: Record<
  ReturnType<typeof useSettings>["arrCredentials"]["sonarr"],
  string
> = {
  present: "vorhanden (verborgen)",
  missing: "fehlend",
  invalid: "ungültige serverseitige Konfiguration",
  unknown: "unbekannt",
};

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
  numericKey: WritableSettingKey;
  numericId: string;
  numericLabel: string;
  numericMin: number;
  numericMax: number;
  numericHelp: string;
  secondaryNumeric?: {
    key: WritableSettingKey;
    id: string;
    label: string;
    min: number;
    max: number;
    help: string;
  };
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
    numericKey: "integration.sonarr.windowDays",
    numericId: "sonarr-window",
    numericLabel: "RSS-Aktualitätsfenster (Tage)",
    numericMin: SETTING_DEFINITIONS["integration.sonarr.windowDays"].min,
    numericMax: SETTING_DEFINITIONS["integration.sonarr.windowDays"].max,
    numericHelp: "1–90 Tage; nur überwachte Serien. Snapshots sind zeit- und mengenbegrenzt.",
    secondaryNumeric: {
      key: "integration.sonarr.inventoryMaxMiB",
      id: "sonarr-inventory",
      label: "Maximales Sonarr-Inventar (MiB)",
      min: SETTING_DEFINITIONS["integration.sonarr.inventoryMaxMiB"].min,
      max: SETTING_DEFINITIONS["integration.sonarr.inventoryMaxMiB"].max,
      help: "1–64 MiB; Produktdefault 20 MiB. Obergrenze für die Sonarr-API-Antwort bei großen Mediatheken.",
    },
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
    numericKey: "integration.radarr.inventoryMaxMiB",
    numericId: "radarr-inventory",
    numericLabel: "Maximales Radarr-Inventar (MiB)",
    numericMin: SETTING_DEFINITIONS["integration.radarr.inventoryMaxMiB"].min,
    numericMax: SETTING_DEFINITIONS["integration.radarr.inventoryMaxMiB"].max,
    numericHelp:
      "1–64 MiB; Produktdefault 10 MiB. Obergrenze für die API-Antwort, keine Anzahl von Filmen.",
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
  const spec = ARR_CARD_SPECS[target];
  const { getFieldValue, setFieldValue, handleSave, isSaving, hasUnsavedChanges } = form;
  const formError = target === "sonarr" ? form.sonarrFormError : form.radarrFormError;
  const cardKeys: WritableSettingKey[] = [
    spec.enabledKey,
    spec.urlKey,
    spec.numericKey,
    ...(spec.secondaryNumeric ? [spec.secondaryNumeric.key] : []),
  ];
  const dirty = hasUnsavedChanges(cardKeys);

  return (
    <Card>
      <CardHeader>
        <CardTitle>{spec.title}</CardTitle>
        <CardDescription>{spec.description}</CardDescription>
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
            value={getFieldValue(spec.urlKey)}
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
        <div>
          <label htmlFor={spec.numericId} className="text-sm font-medium">
            {spec.numericLabel}
          </label>
          <Input
            id={spec.numericId}
            type="number"
            min={spec.numericMin}
            max={spec.numericMax}
            step="1"
            value={getFieldValue(spec.numericKey)}
            onChange={(event) => setFieldValue(spec.numericKey, event.target.value)}
            className="mt-1"
          />
          <p className="text-xs text-muted-foreground mt-1">{spec.numericHelp}</p>
        </div>
        {spec.secondaryNumeric && (
          <div>
            <label htmlFor={spec.secondaryNumeric.id} className="text-sm font-medium">
              {spec.secondaryNumeric.label}
            </label>
            <Input
              id={spec.secondaryNumeric.id}
              type="number"
              min={spec.secondaryNumeric.min}
              max={spec.secondaryNumeric.max}
              step="1"
              value={getFieldValue(spec.secondaryNumeric.key)}
              onChange={(event) => setFieldValue(spec.secondaryNumeric!.key, event.target.value)}
              className="mt-1"
            />
            <p className="text-xs text-muted-foreground mt-1">{spec.secondaryNumeric.help}</p>
          </div>
        )}
        <div className="flex flex-wrap items-start gap-3">
          <Button
            onClick={() => void handleSave(cardKeys)}
            disabled={formError !== null}
            aria-disabled={isSaving}
            aria-busy={isSaving}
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
