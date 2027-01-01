"use client";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Loader2, Save } from "lucide-react";
import type { InventorySyncStatus } from "@/inventory/types";
import type { CatalogueStatus } from "@/catalogue/types";
import {
  DEFAULT_PRODUCT_SETTINGS,
  SETTING_DEFINITIONS,
  normalizeSetting,
} from "@/lib/settings-schema";
import type { useSettings } from "@/contexts/settings-context";
import type { useSettingsForm } from "@/hooks/use-settings-form";
import { LANGUAGE_POLICY_SETTING_KEY, type LanguagePolicy } from "@/lib/language-policy";
import { ArrIntegrationCard } from "./arr-integration-card";
import { SyncStatusCard, type SyncStatusTile } from "./sync-status-card";

const TOLERANCE_CONTROLS = [
  {
    key: "matching.movie.tolerancePercent",
    id: "movie-tolerance",
    label: "Film-Laufzeittoleranz (%)",
  },
  {
    key: "matching.sonarr.tolerancePercent",
    id: "series-tolerance",
    label: "Serien-Laufzeittoleranz (%)",
  },
  {
    key: "matching.movie.yearTolerance",
    id: "movie-year-tolerance",
    label: "Film-Erscheinungsjahr (± Jahre)",
  },
] as const;

const LANGUAGE_PREFERENCES: {
  key: Exclude<keyof LanguagePolicy, "version">;
  title: string;
  description: string;
}[] = [
  {
    key: "includeOriginalAudio",
    title: "Originalton ohne deutsche Tonspur",
    description: "Als neutrale OV-Fassung anbieten, niemals als GERMAN kennzeichnen.",
  },
  {
    key: "includeGermanSubtitleOnly",
    title: "Originalton mit deutschen Untertiteln",
    description: "Als eigene Untertitel-Fassung anbieten, nicht als deutschsprachigen Ton.",
  },
  {
    key: "includeAudioDescription",
    title: "Audiodeskription",
    description: "Nur als eigene Variante anbieten, wenn deutscher Ton nachgewiesen ist.",
  },
  {
    key: "includeSignLanguage",
    title: "Gebärdenfassung",
    description: "Nur als eigene Variante anbieten, wenn deutscher Ton nachgewiesen ist.",
  },
  {
    key: "includeClearSpeech",
    title: "Klare Sprache",
    description: "Nur als eigene Variante anbieten, wenn deutscher Ton nachgewiesen ist.",
  },
  {
    key: "includeUnverifiedLegacy",
    title: "Altbestand ohne belastbaren Sprachnachweis",
    description: "Als neutrale, ungeprüfte Fassung anbieten; niemals als GERMAN kennzeichnen.",
  },
];

type MatchingCardProps = {
  form: ReturnType<typeof useSettingsForm>;
  settings: NonNullable<ReturnType<typeof useSettings>["settings"]>;
  arrCredentials: ReturnType<typeof useSettings>["arrCredentials"];
};

export function ToleranceSettingsCard({ form, settings }: MatchingCardProps) {
  const { getFieldValue, setFieldValue, formState, formError, handleSave, isSaving } = form;
  const toleranceFormError = formError(TOLERANCE_CONTROLS.map(({ key }) => key));
  return (
    <Card>
      <CardHeader>
        <CardTitle>Identitäts-Toleranzen</CardTitle>
        <CardDescription>
          Film, Serie und Filmjahr getrennt prüfen – unabhängig von optionalen Arr-Anbindungen.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {TOLERANCE_CONTROLS.map(({ key, id, label }) => {
          const definition = SETTING_DEFINITIONS[key];
          const invalid = normalizeSetting(key, getFieldValue(key)) === null;
          return (
            <div key={key}>
              <label htmlFor={id} className="text-sm font-medium">
                {label}
              </label>
              <Input
                id={id}
                type="number"
                min={definition.min}
                max={definition.max}
                step="1"
                value={getFieldValue(key)}
                aria-invalid={invalid}
                aria-describedby={`${id}-help`}
                onChange={(event) => setFieldValue(key, event.target.value)}
                className="mt-1"
              />
              <p id={`${id}-help`} className="text-xs text-muted-foreground mt-1">
                Ganze Werte {definition.min}–{definition.max}; Produktdefault{" "}
                {DEFAULT_PRODUCT_SETTINGS[key]}
                {definition.unit === "percent" ? " %" : " Jahr"}.
                {formState[key] !== undefined && formState[key] !== settings[key]
                  ? ` Gespeichert: ${settings[key]}.`
                  : ""}
              </p>
            </div>
          );
        })}
        <p className="text-xs text-muted-foreground">
          Laufzeit: 0 % verlangt exakte Dauer. Sonst gilt ein 5-Sekunden-Boden, gedeckelt auf 25 %
          der belegten Solldauer. Die Mindestdauer oben ist eine andere Regel. Jedes belegte
          Filmjahr wird direkt gegen das kanonische Filmjahr geprüft, nicht gegen ein bereits
          toleriertes anderes Jahr.
        </p>
        <Button
          onClick={() => void handleSave(TOLERANCE_CONTROLS.map(({ key }) => key))}
          disabled={toleranceFormError}
          aria-disabled={isSaving}
          aria-busy={isSaving}
        >
          <Save className="w-4 h-4 mr-2" />
          Toleranzen speichern
        </Button>
        {toleranceFormError && (
          <p role="alert" className="text-sm text-destructive">
            Ganze Werte innerhalb der angegebenen Grenzen eingeben; leere Felder wählen keinen
            Default.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

export function SonarrMetadataCard({ form, arrCredentials }: MatchingCardProps) {
  return (
    <ArrIntegrationCard target="sonarr" form={form} credentialStatus={arrCredentials.sonarr} />
  );
}

export function RadarrMetadataCard({ form, arrCredentials }: MatchingCardProps) {
  return (
    <ArrIntegrationCard target="radarr" form={form} credentialStatus={arrCredentials.radarr} />
  );
}

function renderInventoryTiles(status: InventorySyncStatus): SyncStatusTile[] {
  const formatSync = (at: string | null, err: string | null) =>
    `Letzter Sync: ${at ? new Date(at).toLocaleString("de-DE") : "noch nie"}${err ? ` · Fehler: ${err}` : ""}`;
  const badge = (s: { enabled: boolean; stale: boolean }) =>
    !s.enabled ? "Deaktiviert" : s.stale ? "Veraltet" : "Aktuell";

  return [
    {
      title: "Sonarr-Bestand",
      badgeText: badge(status.sonarr),
      badgeVariant: status.sonarr.stale ? "destructive" : "secondary",
      lines: [
        `${status.sonarr.count} Serien · ${status.sonarr.episodeCount ?? 0} Episoden · ${status.sonarr.missingCount} fehlend überwacht`,
        formatSync(status.sonarr.lastSyncedAt, status.sonarr.lastError),
      ],
    },
    {
      title: "Radarr-Bestand",
      badgeText: badge(status.radarr),
      badgeVariant: status.radarr.stale ? "destructive" : "secondary",
      lines: [
        `${status.radarr.count} Filme · ${status.radarr.missingCount} fehlend überwacht`,
        formatSync(status.radarr.lastSyncedAt, status.radarr.lastError),
      ],
    },
  ];
}

export function InventorySyncCard({ form }: MatchingCardProps) {
  return (
    <SyncStatusCard<InventorySyncStatus>
      form={form}
      title="Arr-Bestands-Snapshot (Read-Only)"
      description="Spiegelt periodisch den überwachten Bestand aus Sonarr und Radarr lokal, damit Suchen und RSS auch bei kurzen Arr-Neustarts unterbrechungsfrei weiterlaufen. Sonarr und Radarr bleiben alleinige Quelle für Besitz und Überwachung."
      endpoint="/api/inventory/sync"
      fallbackError="Arr-Bestand konnte nicht synchronisiert werden."
      renderTiles={renderInventoryTiles}
      settingKey="inventory.syncIntervalMinutes"
      defaultInputValue="15"
      inputId="inventory-sync-interval"
      inputLabel="Sync-Intervall (Minuten)"
      inputMin={1}
      inputMax={1440}
      inputHelp="1–1440 Minuten; Produktdefault 15 Minuten."
      saveLabel="Intervall speichern"
      syncLabel="Arr-Bestand jetzt synchronisieren"
    />
  );
}

type CatalogueStatusPayload = CatalogueStatus & { running?: boolean; minDurationSeconds?: number };

export function CatalogueSyncCard({ form }: MatchingCardProps) {
  return (
    <SyncStatusCard<CatalogueStatusPayload>
      form={form}
      title="Lokaler Mediathek-Katalog"
      description="Speichert die offizielle MediathekView-Filmliste lokal (täglicher Voll-Sync + stündliches Diff) für schnelle lokale Suchen ohne externe API-Abhängigkeit."
      endpoint="/api/catalogue/sync"
      postBody={{ mode: "auto" }}
      extractPostStatus={(p) =>
        p && typeof p === "object"
          ? ((p as { status?: CatalogueStatusPayload | null }).status ?? null)
          : null
      }
      fallbackError="Katalog-Aktualisierung fehlgeschlagen"
      renderTiles={(status, syncing) => [
        {
          title: "Einträge",
          badgeText: `${status.itemCount.toLocaleString("de-DE")} (${status.backend})`,
          badgeVariant: status.itemCount > 0 ? "default" : "secondary",
          lines: [
            `Voll-Sync: ${status.lastFullSyncAt ? new Date(status.lastFullSyncAt).toLocaleString("de-DE") : "ausstehend"}`,
          ],
        },
        {
          title: "Inkrementelles Diff",
          badgeText: status.running || syncing ? "läuft" : status.lastError ? "Fehler" : "bereit",
          badgeVariant: status.lastError ? "destructive" : "secondary",
          lines: [
            `Letztes Diff: ${status.lastDiffSyncAt ? new Date(status.lastDiffSyncAt).toLocaleString("de-DE") : "noch keines"}${status.lastError ? ` · ${status.lastError}` : ""}`,
          ],
        },
      ]}
      settingKey="catalogue.minDurationSeconds"
      inputId="catalogue-min-duration"
      inputLabel="Mindestdauer beim Import (Sekunden)"
      inputMin={0}
      inputMax={7200}
      inputHelp="Filtert kurze Nachrichten-Schnipsel beim Katalog-Import (0–7200 s; Produktdefault 120 s)."
      saveLabel="Mindestdauer speichern"
      syncLabel="Katalog jetzt aktualisieren"
      secondarySync={{
        label: "Voll-Sync erzwingen",
        postBody: { mode: "full", force: true },
      }}
    />
  );
}

export function LanguageSettingsCard({ form }: MatchingCardProps) {
  const { getLanguagePolicy, setLanguagePreference, handleSave, isSaving } = form;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Sprache und Fassungen</CardTitle>
        <CardDescription>
          Bestimmt, welche zusätzlichen Fassungen in deutschen Feeds sichtbar sind. Deutsch als
          Tonspur wird ausschließlich bei belastbarem Nachweis angegeben; diese Schutzregel lässt
          sich hier nicht abschalten.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {LANGUAGE_PREFERENCES.map(({ key, title, description }) => (
          <label
            key={key}
            htmlFor={`language-pref-${key}`}
            aria-label={title}
            className="flex items-start gap-3 rounded-md border p-3"
          >
            <input
              id={`language-pref-${key}`}
              type="checkbox"
              checked={getLanguagePolicy()[key]}
              onChange={(event) => setLanguagePreference(key, event.target.checked)}
              className="mt-1 h-4 w-4 rounded border-input"
            />
            <span className="space-y-1">
              <span className="block text-sm font-medium">{title}</span>
              <span className="block text-xs text-muted-foreground">{description}</span>
            </span>
          </label>
        ))}
        <Button
          onClick={() => void handleSave([LANGUAGE_POLICY_SETTING_KEY])}
          aria-disabled={isSaving}
          aria-busy={isSaving}
        >
          {isSaving ? (
            <Loader2 className="w-4 h-4 mr-2 animate-spin" />
          ) : (
            <Save className="w-4 h-4 mr-2" />
          )}
          Sprachpräferenzen speichern
        </Button>
      </CardContent>
    </Card>
  );
}
