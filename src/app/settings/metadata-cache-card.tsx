"use client";

import { useState } from "react";
import { Loader2, Save, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { useToast } from "@/components/shared/toast-provider";
import { useWritesEnabled } from "@/contexts/live-events-context";
import type { useSettingsForm } from "@/hooks/use-settings-form";
import { apiFetch } from "@/lib/api-client";
import { normalizeSetting, SETTING_DEFINITIONS } from "@/lib/settings-schema";
import { ResetSettingButton } from "./reset-setting-button";

/** Metadata TTL card with live validation, single-setting reset, and toast-driven cache clearing. */
export function MetadataCacheCard({ form }: { form: ReturnType<typeof useSettingsForm> }) {
  const writesEnabled = useWritesEnabled();
  const { pushToast } = useToast();
  const { getFieldValue, setFieldValue, handleSave, hasUnsavedChanges, isSaving } = form;
  const [isClearing, setIsClearing] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const ttlInvalid =
    normalizeSetting("cache.ttl.metadata", getFieldValue("cache.ttl.metadata")) === null;
  const dirty = hasUnsavedChanges(["cache.ttl.metadata"]);

  const handleClearCache = async () => {
    setConfirmOpen(false);
    setIsClearing(true);
    try {
      const data = await apiFetch<{ success?: boolean }>("/api/cache", { method: "DELETE" });
      if (data?.success) {
        pushToast({
          title: "Cache geleert",
          description:
            "Temporäre Such- und Metadaten-Caches geleert; historische Datenbankzeilen bleiben erhalten.",
          variant: "success",
        });
      } else {
        pushToast({ title: "Fehler beim Leeren des Caches", variant: "error" });
      }
    } catch (err) {
      pushToast({
        title: "Fehler beim Leeren des Caches",
        description: err instanceof Error ? err.message : undefined,
        variant: "error",
      });
    } finally {
      setIsClearing(false);
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
        <div>
          <CardTitle as="h2">Metadaten-Cache</CardTitle>
          <CardDescription>
            Bestimmt, wie lange geladene Serien- und Film-Metadaten (TVDB/TMDB) im lokalen Cache
            zwischengespeichert werden.
          </CardDescription>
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
            <label htmlFor="cache-ttl-metadata" className="text-sm font-medium">
              Metadaten-Cache (Sekunden)
            </label>
            <ResetSettingButton
              form={form}
              settingKey="cache.ttl.metadata"
              label="Metadaten-Cache"
            />
          </div>
          <Input
            id="cache-ttl-metadata"
            type="number"
            min={SETTING_DEFINITIONS["cache.ttl.metadata"].min}
            max={SETTING_DEFINITIONS["cache.ttl.metadata"].max}
            step="1"
            value={getFieldValue("cache.ttl.metadata")}
            aria-invalid={ttlInvalid}
            onChange={(e) => setFieldValue("cache.ttl.metadata", e.target.value)}
            className="mt-1 tabular-nums"
          />
          <p className="text-xs text-muted-foreground mt-1">
            Wie lange Show-Informationen (Episodenlisten, Titel) gespeichert werden. Standard: 86400
            (24 Stunden).
          </p>
          {ttlInvalid && (
            <p role="alert" className="text-xs text-status-error mt-1">
              Bitte eine ganze Zahl zwischen {SETTING_DEFINITIONS["cache.ttl.metadata"].min} und{" "}
              {SETTING_DEFINITIONS["cache.ttl.metadata"].max} Sekunden eingeben.
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            onClick={() => void handleSave(["cache.ttl.metadata"])}
            disabled={ttlInvalid || !writesEnabled}
            aria-disabled={isSaving || ttlInvalid || !writesEnabled}
            aria-busy={isSaving}
            title={!writesEnabled ? "Im Wartungsmodus deaktiviert" : undefined}
          >
            {isSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
            Speichern
          </Button>
          <Button variant="outline" onClick={() => setConfirmOpen(true)} disabled={isClearing}>
            {isClearing ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Trash2 className="w-4 h-4" />
            )}
            {isClearing ? "Wird geleert..." : "Cache leeren"}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          Tipp: „Cache leeren“ erneuert die temporären Caches bei der nächsten Anfrage (funktioniert
          auch im Wartungsmodus).
        </p>

        <ConfirmDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          title="Cache leeren?"
          description="Nur temporäre Such- und Metadaten-Caches werden geleert. Historische Serien-/Episodenzeilen in der Datenbank bleiben erhalten."
          confirmLabel="Cache leeren"
          busy={isClearing}
          onConfirm={handleClearCache}
        />
      </CardContent>
    </Card>
  );
}
