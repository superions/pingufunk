"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { DecisionDiagnosis } from "@/components/decision-diagnosis";
import { PageHeader } from "@/components/shared/page-header";
import { useLiveEventsStatus } from "@/contexts/live-events-context";
import { readUiDiagnosis } from "@/lib/ui-diagnostics";
import type { DecisionReport } from "@/lib/decision-diagnostics";
import { ActivityLogPanel } from "./activity-log-panel";
import { MatchDebugger, type MatchDebuggerInitialTarget } from "./match-debugger";

function parsePositiveInt(value: string | null): number | undefined {
  if (!value || !/^\d+$/.test(value.trim())) return undefined;
  const num = Number.parseInt(value.trim(), 10);
  return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

function parseNonNegativeInt(value: string | null): number | undefined {
  if (!value || !/^\d+$/.test(value.trim())) return undefined;
  const num = Number.parseInt(value.trim(), 10);
  return Number.isSafeInteger(num) && num >= 0 ? num : undefined;
}

export default function LogsPage() {
  const [activeTab, setActiveTab] = useState<"live" | "match">("live");
  const [initialMatchTarget, setInitialMatchTarget] = useState<MatchDebuggerInitialTarget | null>(
    null
  );
  const [report, setReport] = useState<DecisionReport | null>(null);
  const { connected: sseConnected } = useLiveEventsStatus();

  // Read deep-link query params + auto-load last browser-tab diagnosis on mount (0 writes).
  useEffect(() => {
    setReport(readUiDiagnosis());

    const params = new URLSearchParams(window.location.search);
    const tab = params.get("tab");
    const kind = params.get("kind");
    const tvdbId = parsePositiveInt(params.get("tvdbId"));
    const tmdbId = parsePositiveInt(params.get("tmdbId"));
    const season = parseNonNegativeInt(params.get("season"));
    const episode = parseNonNegativeInt(params.get("episode"));

    if (tab === "match" || kind === "series" || kind === "movie") {
      setActiveTab("match");
    }
    if (kind === "series" && tvdbId !== undefined) {
      setInitialMatchTarget({ kind: "series", id: tvdbId, season, episode });
    } else if (kind === "movie" && tmdbId !== undefined) {
      setInitialMatchTarget({ kind: "movie", id: tmdbId });
    }
  }, []);

  const handleTabChange = (value: string) => {
    const next = value === "match" ? "match" : "live";
    setActiveTab(next);
    const params = new URLSearchParams(window.location.search);
    if (next === "match") params.set("tab", "match");
    else {
      params.delete("tab");
      params.delete("kind");
      params.delete("tvdbId");
      params.delete("tmdbId");
      params.delete("season");
      params.delete("episode");
    }
    const qs = params.toString();
    window.history.replaceState(
      window.history.state,
      "",
      qs ? `${window.location.pathname}?${qs}` : window.location.pathname
    );
  };

  return (
    <div className="p-4 md:p-6 lg:p-8 max-w-6xl mx-auto space-y-6">
      <PageHeader
        title="Diagnose & Live-Aktivität"
        description="Persistentes, redaktiertes Audit-Log aller Newznab-, SAB-, Sync- und Worker-Ereignisse sowie schreibfreier Match-Debugger."
        actions={
          <Badge
            variant="outline"
            className={
              sseConnected
                ? "border-status-success-border bg-status-success-surface text-status-success text-xs"
                : "text-xs text-muted-foreground"
            }
          >
            {sseConnected ? "Live (SSE)" : "Polling"}
          </Badge>
        }
      />

      <Tabs value={activeTab} onValueChange={handleTabChange} className="space-y-4">
        <TabsList>
          <TabsTrigger value="live">Audit-Log &amp; Live</TabsTrigger>
          <TabsTrigger value="match">Match-Diagnose</TabsTrigger>
        </TabsList>

        <TabsContent value="live" className="space-y-6">
          <ActivityLogPanel />

          <Card>
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
              <CardTitle as="h2" className="text-base">
                Letzte Suchdiagnose dieses Browser-Tabs
              </CardTitle>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setReport(readUiDiagnosis())}
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Bericht neu lesen
              </Button>
            </CardHeader>
            <CardContent className="space-y-4">
              <p className="text-xs text-muted-foreground">
                Automatisch beim Öffnen geladen (max. 5 Minuten gültig). Keine Suchtexte,
                Medien-URLs, Bibliotheksdaten oder Tokens gespeichert.
              </p>
              <DecisionDiagnosis report={report} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle as="h2" className="text-base">
                Die Zustände getrennt prüfen
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2.5 text-sm">
              <p>
                <Link href="/search" className="underline">
                  Suche
                </Link>{" "}
                /{" "}
                <Link href="/search?type=movies" className="underline">
                  Filme
                </Link>
                : Katalog, Fassung und Beleggrenzen der jeweiligen Anfrage.
              </p>
              <p>
                <Link href="/downloads" className="underline">
                  Downloads
                </Link>
                : Auftrag, lokaler Dateizustand und optional zugeordneter Arr-Import. Completed
                allein bestätigt keinen Import.
              </p>
              <p>
                <Link href="/settings" className="underline">
                  Einstellungen
                </Link>
                : aktuelle Runtime-/Tool-/Backendbereitschaft.
              </p>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="match">
          <MatchDebugger initialTarget={initialMatchTarget} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
