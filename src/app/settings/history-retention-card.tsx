"use client";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { History, Loader2, Save } from "lucide-react";
import { useWritesEnabled } from "@/contexts/live-events-context";
import type { useSettingsForm } from "@/hooks/use-settings-form";

interface HistoryRetentionCardProps {
  form: ReturnType<typeof useSettingsForm>;
}

const RETENTION_KEYS = [
  "download.historyRetentionDays",
  "download.failedRetentionDays",
  "download.historyMaxEntries",
] as const;

export function HistoryRetentionCard({ form }: HistoryRetentionCardProps) {
  const writesEnabled = useWritesEnabled();
  const { getFieldValue, setFieldValue, handleSave, isSaving } = form;
  const retentionDaysError = form.formError(["download.historyRetentionDays"]);
  const failedDaysError = form.formError(["download.failedRetentionDays"]);
  const maxEntriesError = form.formError(["download.historyMaxEntries"]);
  const hasError = retentionDaysError || failedDaysError || maxEntriesError;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <History className="w-5 h-5" />
          History-Aufbewahrung (Datenbank)
        </CardTitle>
        <CardDescription>
          Optionale automatische Bereinigung alter abgeschlossener und fehlgeschlagener
          Datenbank-Einträge. Dateien auf dem Datenträger und aktive Queue-Jobs werden niemals
          angetastet.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label htmlFor="download-history-retention-days" className="text-sm font-medium block">
              Aufbewahrungsdauer (Tage, 0 = aus)
            </label>
            <Input
              id="download-history-retention-days"
              type="number"
              min={0}
              max={365}
              step={1}
              value={getFieldValue("download.historyRetentionDays")}
              onChange={(event) =>
                setFieldValue("download.historyRetentionDays", event.target.value)
              }
              aria-invalid={retentionDaysError}
              className="mt-1"
            />
            <p className="text-xs text-muted-foreground mt-1">
              Empfohlen ≥ 7 Tage, damit Sonarr/Radarr fertige Downloads sicher importieren können
              (0–365 Tage; 0 deaktiviert die Altersgrenze).
            </p>
            {retentionDaysError && (
              <p role="alert" className="text-xs text-destructive mt-1">
                Bitte eine ganze Zahl zwischen 0 und 365 eingeben.
              </p>
            )}
          </div>

          <div>
            <label htmlFor="download-failed-retention-days" className="text-sm font-medium block">
              Fehlgeschlagene Jobs (Tage, 0 = allgemein)
            </label>
            <Input
              id="download-failed-retention-days"
              type="number"
              min={0}
              max={365}
              step={1}
              value={getFieldValue("download.failedRetentionDays")}
              onChange={(event) =>
                setFieldValue("download.failedRetentionDays", event.target.value)
              }
              aria-invalid={failedDaysError}
              className="mt-1"
            />
            <p className="text-xs text-muted-foreground mt-1">
              Optionale getrennte Aufbewahrung nur für fehlgeschlagene DB-Einträge (0–365 Tage; 0
              nutzt die allgemeine Aufbewahrungsdauer).
            </p>
            {failedDaysError && (
              <p role="alert" className="text-xs text-destructive mt-1">
                Bitte eine ganze Zahl zwischen 0 und 365 eingeben.
              </p>
            )}
          </div>

          <div>
            <label htmlFor="download-history-max-entries" className="text-sm font-medium block">
              Maximale History-Einträge (0 = unbegrenzt)
            </label>
            <Input
              id="download-history-max-entries"
              type="number"
              min={0}
              max={10000}
              step={1}
              value={getFieldValue("download.historyMaxEntries")}
              onChange={(event) => setFieldValue("download.historyMaxEntries", event.target.value)}
              aria-invalid={maxEntriesError}
              className="mt-1"
            />
            <p className="text-xs text-muted-foreground mt-1">
              Behält höchstens diese Anzahl neuester History-Zeilen in der Datenbank (0–10.000; 0 =
              unbegrenzt).
            </p>
            {maxEntriesError && (
              <p role="alert" className="text-xs text-destructive mt-1">
                Bitte eine ganze Zahl zwischen 0 und 10000 eingeben.
              </p>
            )}
          </div>
        </div>

        <Button
          onClick={() => void handleSave([...RETENTION_KEYS])}
          disabled={hasError || !writesEnabled}
          aria-disabled={isSaving || hasError || !writesEnabled}
          aria-busy={isSaving}
          title={!writesEnabled ? "Im Wartungsmodus deaktiviert" : undefined}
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
  );
}
