"use client";

import { AlertTriangle, Loader2, Upload } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import type { ConfigBackupDiff, ConfigBackupImportMode } from "@/lib/config-backup";
import type { collectPendingBackupSecrets } from "@/lib/secret-catalog";

type PendingBackupSecret = ReturnType<typeof collectPendingBackupSecrets>[number];

interface ConfigBackupPreviewProps {
  fileName: string | null;
  mode: ConfigBackupImportMode;
  preview: ConfigBackupDiff | null;
  success: string | null;
  pendingSecrets: PendingBackupSecret[];
  busy: boolean;
  writesEnabled: boolean;
  confirmReplaceOpen: boolean;
  onConfirmReplaceOpenChange: (open: boolean) => void;
  onApplyClick: () => void;
  onConfirmReplace: () => void;
  onCancel: () => void;
}

function buildReplaceConfirmDescription(preview: ConfigBackupDiff): string {
  const parts: string[] = [];
  if (preview.settingsRemoved.length > 0) {
    parts.push(`${preview.settingsRemoved.length} Einstellung(en)`);
  }
  if (preview.rulesetsRemoved.length > 0) {
    parts.push(`${preview.rulesetsRemoved.length} Ruleset(s)`);
  }
  if (parts.length === 0) {
    return "Der Modus „Ersetzen (replace)“ wird atomar angewendet. Es werden keine bestehenden Einstellungen oder Rulesets gelöscht; interne Zustände (internal.*) und Server-Secrets bleiben unberührt.";
  }
  return `Der Modus „Ersetzen (replace)“ löscht dauerhaft ${parts.join(" und ")}, die nicht in der Backup-Datei enthalten sind. Interne Laufzeitdaten (internal.*) und Server-Secrets bleiben unberührt. Vorgang jetzt atomar ausführen?`;
}

export function ConfigBackupPreview({
  fileName,
  mode,
  preview,
  success,
  pendingSecrets,
  busy,
  writesEnabled,
  confirmReplaceOpen,
  onConfirmReplaceOpenChange,
  onApplyClick,
  onConfirmReplace,
  onCancel,
}: ConfigBackupPreviewProps) {
  const hasDeletions =
    preview !== null && (preview.settingsRemoved.length > 0 || preview.rulesetsRemoved.length > 0);

  return (
    <>
      {preview && (
        <div className="rounded-lg border p-4 space-y-3 bg-muted/30">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm font-medium">
              Dry-Run-Vorschau für <code>{fileName}</code>
            </div>
            <Badge
              variant="outline"
              className={
                mode === "replace"
                  ? "border-status-warning-border bg-status-warning-surface text-status-warning"
                  : undefined
              }
            >
              Modus: {mode === "replace" ? "Ersetzen (replace)" : "Zusammenführen (merge)"}
            </Badge>
          </div>
          <ul className="text-xs text-muted-foreground space-y-1 tabular-nums">
            <li>
              Einstellungen: <strong>{preview.settingsChanged.length}</strong> geändert,{" "}
              {preview.settingsRemoved.length > 0 && (
                <>
                  <strong className="text-status-error">{preview.settingsRemoved.length}</strong>{" "}
                  entfernt,{" "}
                </>
              )}
              {preview.settingsUnchanged} unverändert
            </li>
            <li>
              Rulesets: <strong>{preview.rulesetsAdded}</strong> neu,{" "}
              <strong>{preview.rulesetsUpdated}</strong> aktualisiert,{" "}
              {preview.rulesetsRemoved.length > 0 && (
                <>
                  <strong className="text-status-error">{preview.rulesetsRemoved.length}</strong>{" "}
                  entfernt,{" "}
                </>
              )}
              {preview.rulesetsUnchanged} unverändert
            </li>
            <li>
              YouTube: {preview.youtubeChannels} Kanal/Kanäle, {preview.youtubeMappings}{" "}
              Zuordnung(en) ({preview.youtubeChanged ? "wird aktualisiert" : "unverändert"})
            </li>
          </ul>
          {preview.settingsChanged.length > 0 && (
            <div className="max-h-40 overflow-y-auto rounded border bg-background p-2 text-xs font-mono space-y-1">
              {preview.settingsChanged.map((change) => (
                <div key={change.key}>
                  {change.key}: {change.before ?? "(default)"} → {change.after}
                </div>
              ))}
            </div>
          )}
          {hasDeletions && (
            <div className="rounded-md border border-status-error-border bg-status-error-surface/60 p-3 space-y-2">
              <div className="flex items-center gap-2 text-xs font-medium text-status-error">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                Folgende Einträge werden im Modus „Ersetzen (replace)“ entfernt:
              </div>
              {preview.settingsRemoved.length > 0 && (
                <div className="max-h-32 overflow-y-auto rounded border border-status-error-border/50 bg-background p-2 text-xs font-mono space-y-1">
                  {preview.settingsRemoved.map((entry) => (
                    <div key={entry.key}>
                      − {entry.key} ({entry.before})
                    </div>
                  ))}
                </div>
              )}
              {preview.rulesetsRemoved.length > 0 && (
                <div className="max-h-32 overflow-y-auto rounded border border-status-error-border/50 bg-background p-2 text-xs font-mono space-y-1">
                  {preview.rulesetsRemoved.map((entry) => (
                    <div key={entry.id}>
                      − Ruleset: {entry.showName} / {entry.topic} (TVDB {entry.tvdbId})
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant={mode === "replace" ? "destructive" : "default"}
              disabled={busy || !writesEnabled}
              title={!writesEnabled ? "Im Wartungsmodus deaktiviert" : undefined}
              onClick={onApplyClick}
            >
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />}
              Import atomar anwenden
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
              Abbrechen
            </Button>
          </div>
        </div>
      )}

      {(preview || success) && (
        <div className="rounded-lg border p-4 space-y-2 bg-muted/20">
          <p className="text-sm font-medium">Serverseitige Secrets (nicht im Backup enthalten)</p>
          {pendingSecrets.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              Alle abgefragten serverseitigen Secrets sind derzeit konfiguriert.
            </p>
          ) : (
            <ul className="space-y-1.5 text-xs">
              {pendingSecrets.map((item) => (
                <li key={item.label} className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    <strong>{item.label}</strong> (<code>{item.envVar}</code>)
                  </span>
                  <Badge
                    variant="outline"
                    className={
                      item.state === "invalid"
                        ? "border-status-error-border bg-status-error-surface text-status-error"
                        : undefined
                    }
                  >
                    {item.state === "invalid" ? "Fehlkonfiguriert" : "Nicht konfiguriert"}
                  </Badge>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {preview && (
        <ConfirmDialog
          open={confirmReplaceOpen}
          onOpenChange={onConfirmReplaceOpenChange}
          title="Konfiguration im Ersetzen-Modus importieren?"
          description={buildReplaceConfirmDescription(preview)}
          confirmLabel="Ja, ersetzen & anwenden"
          cancelLabel="Abbrechen"
          variant="destructive"
          busy={busy}
          onConfirm={onConfirmReplace}
        />
      )}
    </>
  );
}
