"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ApiClientError, apiFetch } from "@/lib/api-client";
import * as T from "@/components/ui/table";
import * as Alert from "@/components/ui/alert-dialog";
import { Loader2, RefreshCw, Trash2 } from "lucide-react";
import { useWritesEnabled } from "@/contexts/live-events-context";
import type { EnrichmentHealthSummary } from "@/sources/enrichment-store";
import { SOURCE_MODULE_DISPLAY_NAMES, type SourceModuleId } from "@/sources/types";

const COLUMNS = ["Aktiv", "Vollständig", "Unvollständig", "Nicht verfügbar", "Aktion"] as const;
const MAINTENANCE =
  "Wartungsmodus aktiv: Schreibvorgänge sind deaktiviert (PINGUFUNK_WRITES_ENABLED=0).";
const BTN = { type: "button", variant: "outline", size: "sm" } as const;
const NUM = "text-right tabular-nums";
const OK_CLS = `${NUM} text-emerald-600 dark:text-emerald-400`;
const WARN_CLS = `${NUM} font-medium text-amber-600 dark:text-amber-400`;
const MUTED_CLS = `${NUM} text-muted-foreground`;
type ClearTarget = "all" | SourceModuleId;
type Feedback = { kind: "error" | "success"; text: string };
type CachePayload = {
  enrichmentHealth?: EnrichmentHealthSummary;
  success?: boolean;
  deletedCount?: number;
  error?: string;
};
const moduleLabel = (id: SourceModuleId): string => SOURCE_MODULE_DISPLAY_NAMES[id];
const errSuffix = (e: unknown) => (e instanceof Error && e.message ? `: ${e.message}` : "");

export function EnrichmentCacheCard() {
  const writesEnabled = useWritesEnabled();
  const [summary, setSummary] = useState<EnrichmentHealthSummary | null>(null);
  const [busy, setBusy] = useState<"load" | "clear" | null>(null);
  const [pending, setPending] = useState<ClearTarget | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const genRef = useRef(0);

  const loadHealth = useCallback(async (keepFeedback = false) => {
    const gen = ++genRef.current;
    setBusy("load");
    if (!keepFeedback) setFeedback(null);
    try {
      const data = await apiFetch<CachePayload | null>("/api/cache", { timeoutMs: 5_000 });
      const health = data?.enrichmentHealth;
      if (!health?.totals || !Array.isArray(health.modules)) {
        throw new Error(data?.error || "Unerwartete Antwort");
      }
      if (gen === genRef.current) setSummary(health);
    } catch (err) {
      if (gen === genRef.current) {
        setFeedback({ kind: "error", text: `Enrichment-Übersicht nicht geladen${errSuffix(err)}` });
      }
    } finally {
      if (gen === genRef.current) setBusy(null);
    }
  }, []);

  // Mounted lazily by Radix TabsContent when the Cache tab opens; invalidate reads on unmount.
  useEffect(() => {
    void loadHealth(false);
    return () => void (genRef.current += 1);
  }, [loadHealth]);

  const confirmClear = async () => {
    if (!pending) return;
    const target = pending;
    const clearGen = ++genRef.current;
    setPending(null);
    setBusy("clear");
    setFeedback(null);
    try {
      const qs = target === "all" ? "" : `&sourceModule=${encodeURIComponent(target)}`;
      const data = await apiFetch<CachePayload | null>(`/api/cache?scope=enrichment${qs}`, {
        method: "DELETE",
        timeoutMs: 15_000,
      });
      if (clearGen !== genRef.current) return;
      if (!data?.success) throw new Error(data?.error || "Cache-Reset abgelehnt");
      const n = typeof data.deletedCount === "number" ? data.deletedCount : 0;
      const label = target === "all" ? "Alle Sender" : moduleLabel(target);
      const countText = n === 1 ? "1 Eintrag" : `${n} Einträge`;
      setFeedback({ kind: "success", text: `${label}: ${countText} gelöscht.` });
      await loadHealth(true);
    } catch (err) {
      if (clearGen === genRef.current) {
        if (err instanceof ApiClientError && err.status === 503) {
          setFeedback({ kind: "error", text: err.message || MAINTENANCE });
        } else {
          setFeedback({ kind: "error", text: `Cache-Reset fehlgeschlagen${errSuffix(err)}` });
        }
      }
    } finally {
      if (clearGen === genRef.current) setBusy((prev) => (prev === "clear" ? null : prev));
    }
  };

  const targetText = pending === "all" ? "alle Sender" : pending ? moduleLabel(pending) : "";
  const ClearIcon = busy === "clear" ? Loader2 : Trash2;
  const resetDesc =
    pending === "all"
      ? "Alle gespeicherten Enrichment-Zeilen und aktiven Negativ-Cooldowns werden entfernt. Bei künftigen Suchen werden Sprache und Auflösung neu ermittelt."
      : `Gespeicherte Enrichment-Zeilen für ${targetText} sowie aktive Negativ-Cooldowns werden entfernt. Andere Sender bleiben unberührt.`;

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <CardTitle>Enrichment-Cache pro Sender</CardTitle>
          <CardDescription>
            Aktive Quellen-Anreicherungen pro Sendermodul. Unvollständige Zeilen ohne verifizierte
            Sprache oder Auflösung lassen sich gezielt zurücksetzen.
          </CardDescription>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button {...BTN} disabled={busy !== null} onClick={() => void loadHealth(false)}>
            <RefreshCw className={`w-4 h-4 mr-2 ${busy === "load" ? "animate-spin" : ""}`} />
            Aktualisieren
          </Button>
          <Button
            {...BTN}
            disabled={busy !== null || !writesEnabled}
            title={!writesEnabled ? "Im Wartungsmodus deaktiviert" : undefined}
            onClick={() => setPending("all")}
          >
            <ClearIcon className={`w-4 h-4 mr-2 ${busy === "clear" ? "animate-spin" : ""}`} />
            Alle Sender leeren
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {feedback?.kind === "error" && (
          <p role="alert" className="text-sm text-destructive">
            {feedback.text}
          </p>
        )}
        {feedback?.kind === "success" && (
          <output className="block text-sm text-emerald-600 dark:text-emerald-400">
            {feedback.text}
          </output>
        )}
        {!summary && busy === "load" && (
          <output className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="w-4 h-4 animate-spin" />
            Enrichment-Übersicht wird geladen…
          </output>
        )}
        {summary && (
          <>
            <p className="text-xs text-muted-foreground">
              Gesamt aktiv: {summary.totals.total} · Vollständig: {summary.totals.okComplete} ·
              Unvollständig: {summary.totals.okIncomplete} · Nicht verfügbar:{" "}
              {summary.totals.unavailable}
            </p>
            <div className="rounded-md border">
              <T.Table>
                <T.TableHeader>
                  <T.TableRow>
                    <T.TableHead>Sender</T.TableHead>
                    {COLUMNS.map((col) => (
                      <T.TableHead key={col} className="text-right">
                        {col}
                      </T.TableHead>
                    ))}
                  </T.TableRow>
                </T.TableHeader>
                <T.TableBody>
                  {summary.modules.map((row) => {
                    const label = moduleLabel(row.sourceModule);
                    return (
                      <T.TableRow key={row.sourceModule}>
                        <T.TableCell className="font-medium">{label}</T.TableCell>
                        <T.TableCell className={NUM}>{row.total}</T.TableCell>
                        <T.TableCell className={OK_CLS}>{row.okComplete}</T.TableCell>
                        <T.TableCell className={row.okIncomplete > 0 ? WARN_CLS : MUTED_CLS}>
                          {row.okIncomplete}
                        </T.TableCell>
                        <T.TableCell className={MUTED_CLS}>{row.unavailable}</T.TableCell>
                        <T.TableCell className="text-right">
                          <Button
                            {...BTN}
                            aria-label={`Cache leeren (${label})`}
                            disabled={busy !== null || !writesEnabled}
                            title={!writesEnabled ? "Im Wartungsmodus deaktiviert" : undefined}
                            onClick={() => setPending(row.sourceModule)}
                          >
                            <Trash2 className="w-3.5 h-3.5 mr-1.5" />
                            Cache leeren
                          </Button>
                        </T.TableCell>
                      </T.TableRow>
                    );
                  })}
                </T.TableBody>
              </T.Table>
            </div>
          </>
        )}
        <Alert.AlertDialog open={pending !== null} onOpenChange={(o) => !o && setPending(null)}>
          <Alert.AlertDialogContent>
            <Alert.AlertDialogHeader>
              <Alert.AlertDialogTitle>
                Enrichment-Cache für {targetText} leeren?
              </Alert.AlertDialogTitle>
              <Alert.AlertDialogDescription>{resetDesc}</Alert.AlertDialogDescription>
            </Alert.AlertDialogHeader>
            <Alert.AlertDialogFooter>
              <Alert.AlertDialogCancel>Abbrechen</Alert.AlertDialogCancel>
              <Alert.AlertDialogAction onClick={() => void confirmClear()}>
                Cache leeren
              </Alert.AlertDialogAction>
            </Alert.AlertDialogFooter>
          </Alert.AlertDialogContent>
        </Alert.AlertDialog>
      </CardContent>
    </Card>
  );
}
