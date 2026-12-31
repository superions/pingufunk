"use client";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api-client";
import { parseJobDiagnosis, type JobDiagnosis } from "@/lib/job-diagnostics";
import { decisionReasonLabel } from "./decision-diagnosis";

const files = {
  unverified: "Datei noch nicht abgeschlossen",
  present: "Lokale Datei vorhanden; Größe stimmt mit dem Job überein",
  missing: "Lokale Datei nicht vorhanden (nach Arr-Verschiebung möglich)",
  unsafe: "Datei nicht sicher diesem Job zugeordnet",
  unavailable: "Dateizustand nicht verfügbar",
};
const states: Record<JobDiagnosis["job"], string> = {
  queued: "eingereiht",
  paused: "pausiert",
  downloading: "Transfer läuft",
  converting: "Mux läuft",
  processing: "Verarbeitung läuft",
  completed: "Download abgeschlossen",
  failed: "fehlgeschlagen",
};
const imports = {
  unknown: "Importstatus unbekannt",
  unavailable: "Importprüfung nicht verfügbar",
  blocked: "Arr-Import blockiert",
  reported_import: "Arr-API meldet einen zugeordneten Import",
  conflicting: "Arr-Dateizuordnung widersprüchlich",
};
const reasons = {
  integration_disabled: "Anbindung deaktiviert",
  category_unknown: "Kategorie keiner Arr-Anbindung zugeordnet",
  not_associated: "Kein vollständiger Download-ID-/Dateibeleg",
  window_limited: "Begrenztes API-Fenster – unvollständiger Nachweis",
  request_failed: "API-Anfrage fehlgeschlagen",
  title_mismatch: "Serientitel passt nicht",
  language_mismatch: "Sprache passt nicht",
  quality_mismatch: "Qualität passt nicht",
  path_unavailable: "Importpfad nicht verfügbar",
  import_blocked: "Weitere Importprüfung erforderlich",
  file_mismatch: "History und aktuelle Datei stimmen nicht überein",
  api_file_associated:
    "Gepaarte Grab-/Importhistorie, aktuelle Dateizuordnung und positive API-Dateigröße; Dateiexistenz am Arr-Host nicht physisch geprüft",
};
export function JobDiagnosis({ id }: { id: string }) {
  const [report, setReport] = useState<JobDiagnosis | null>(null),
    [error, setError] = useState(false),
    [loading, setLoading] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const read = async () => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setLoading(true);
    setReport(null);
    setError(false);
    try {
      const raw = await apiFetch<unknown>(`/api/downloads/${encodeURIComponent(id)}/diagnostics`, {
        signal: controller.signal,
        timeoutMs: 15_000,
      });
      const next = parseJobDiagnosis(raw);
      if (!next) throw Error();
      if (!controller.signal.aborted) setReport(next);
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  };
  return (
    <div className="space-y-2">
      {/* The in-flight guard blocks duplicate reads without disabling the focused DOM node. */}
      <Button
        variant="outline"
        size="sm"
        aria-disabled={loading}
        aria-busy={loading}
        onClick={() => void read()}
      >
        {loading ? "Prüfe…" : "Diagnose lesen"}
      </Button>
      {error && (
        <p role="alert" className="text-xs text-status-error">
          Diagnose nicht bestätigt. Kein alter gesunder Status übernommen.
        </p>
      )}
      {report && (
        <div className="text-xs space-y-1" aria-live="polite">
          <p>
            Job: {states[report.job]} · {files[report.file]}
          </p>
          {report.reason && <p>{decisionReasonLabel(report.reason)}</p>}
          <p>
            {imports[report.import.state]}: {reasons[report.import.reason]}
          </p>
          <p className="text-muted-foreground">
            Momentaufnahme von Auftragsstatus, lokaler Datei und optionaler Arr-API. Completed ist
            kein Importbeleg.
          </p>
        </div>
      )}
    </div>
  );
}
