"use client";

import { AlertTriangle, CheckCircle2, XCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { RulesetDryRunCandidate } from "@/matching/ruleset-eval";

export interface DryRunResponse {
  topic: string;
  totalEvaluated: number;
  matchedCount: number;
  rejectedCount: number;
  seriesResolved?: boolean;
  seriesName?: string | null;
  candidates: RulesetDryRunCandidate[];
}

function formatEpisodeCode(season: number, episode: number): string {
  return `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
}

/** Collapsible quick-reference with valid JSON examples for Ruleset filters and title rules. */
export function RulesetJsonHelp() {
  return (
    <details className="rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
      <summary className="cursor-pointer font-medium text-foreground select-none">
        Kurzreferenz: Gültige JSON-Filter &amp; Regex-Beispiele
      </summary>
      <div className="mt-2 space-y-2">
        <div>
          <p className="font-medium text-foreground/90">Filter (JSON-Array)</p>
          <pre className="mt-1 overflow-x-auto rounded border bg-background p-2 font-mono text-[11px]">
            {`[{"attribute":"channel","type":"ExactMatch","value":"ARD"}]`}
          </pre>
          <p className="mt-1">
            Typen: <code>ExactMatch</code>, <code>NotExactMatch</code>, <code>Contains</code>,{" "}
            <code>NotContains</code>, <code>Regex</code>, <code>NotRegex</code>,{" "}
            <code>GreaterThan</code>, <code>LessThan</code> (optional{" "}
            <code>caseInsensitive: true</code>; Attribute: <code>channel</code>, <code>topic</code>,{" "}
            <code>title</code>, <code>description</code>, <code>duration</code> [in Minuten],{" "}
            <code>size</code>, <code>timestamp</code>, <code>url_website</code>).
          </p>
        </div>
        <div>
          <p className="font-medium text-foreground/90">titleRegexRules (JSON-Array)</p>
          <pre className="mt-1 overflow-x-auto rounded border bg-background p-2 font-mono text-[11px]">
            {`[{"type":"regex","field":"title","pattern":"^Tatort:\\\\s*(.+)"}]`}
          </pre>
          <p className="mt-1">
            Typen: <code>regex</code>, <code>replace</code> (mit <code>replacement</code>) und{" "}
            <code>static</code> (mit <code>value</code>).
          </p>
        </div>
        <p>
          Hinweis zu <code>seasonRegex</code> / <code>episodeRegex</code>: Die erste Capture-Gruppe{" "}
          <code>(\d+)</code> liefert die Zahl (z. B. <code>Staffel\s*(\d+)</code> oder{" "}
          <code>Folge\s*(\d+)</code>).
        </p>
      </div>
    </details>
  );
}

/** Renders dry-run catalogue matches, resolved target episodes, and rejection reasons. */
export function RulesetDryRunPreview({ dryRun }: { dryRun: DryRunResponse }) {
  return (
    <div className="rounded-md border bg-muted/30 p-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">
            Dry-Run für &quot;{dryRun.topic}&quot; ({dryRun.totalEvaluated} Katalog-Einträge)
          </span>
          {dryRun.seriesResolved ? (
            <Badge
              variant="outline"
              className="border-status-info-border bg-status-info-surface text-status-info text-[11px]"
            >
              Serien-Auflösung: {dryRun.seriesName ?? "aktiv"}
            </Badge>
          ) : (
            <Badge variant="outline" className="text-[11px] text-muted-foreground">
              Syntax-Extraktion
            </Badge>
          )}
        </div>
        <div className="flex gap-1.5 tabular-nums">
          <Badge
            variant="outline"
            className="border-status-success-border bg-status-success-surface text-status-success"
          >
            {dryRun.matchedCount} Treffer
          </Badge>
          <Badge variant="outline">{dryRun.rejectedCount} Abgelehnt</Badge>
        </div>
      </div>

      {dryRun.candidates.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          Keine Katalog-Einträge für dieses Topic gefunden.
        </p>
      ) : (
        <div className="max-h-56 overflow-y-auto divide-y rounded border bg-background text-xs">
          {dryRun.candidates.map((cand, idx) => (
            <div
              key={`${cand.channel}-${cand.title}-${idx}`}
              className="flex items-start justify-between gap-3 px-3 py-2"
            >
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-1.5">
                  {cand.matched ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-status-success shrink-0" />
                  ) : cand.runtimeRejected ? (
                    <AlertTriangle className="w-3.5 h-3.5 text-status-warning shrink-0" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5 text-status-error shrink-0" />
                  )}
                  <Badge variant="outline" className="text-[11px] shrink-0">
                    {cand.channel}
                  </Badge>
                  <span className="font-medium truncate" title={cand.title}>
                    {cand.title}
                  </span>
                </div>

                {cand.resolvedEpisode && (
                  <div className="flex flex-wrap items-center gap-1.5 pl-5 text-[11px]">
                    <span className="font-mono font-semibold text-status-info">
                      Ziel-Episode:{" "}
                      {formatEpisodeCode(
                        cand.resolvedEpisode.seasonNumber,
                        cand.resolvedEpisode.episodeNumber
                      )}
                    </span>
                    {cand.resolvedEpisode.name && (
                      <span className="text-foreground/85 truncate max-w-[320px]">
                        · {cand.resolvedEpisode.name}
                      </span>
                    )}
                    {cand.resolvedEpisode.runtimeMinutes ? (
                      <span className="text-muted-foreground tabular-nums">
                        ({cand.resolvedEpisode.runtimeMinutes} min)
                      </span>
                    ) : null}
                    {cand.runtimeRejected && (
                      <Badge
                        variant="outline"
                        className="border-status-warning-border bg-status-warning-surface text-status-warning text-[10px]"
                      >
                        Laufzeit-Guard
                      </Badge>
                    )}
                  </div>
                )}

                {cand.rejectionReason && (
                  <p className="text-status-error pl-5">{cand.rejectionReason}</p>
                )}
              </div>

              <div className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                {cand.season !== null && cand.episode !== null
                  ? formatEpisodeCode(cand.season, cand.episode)
                  : cand.absoluteEpisode !== null
                    ? `#${cand.absoluteEpisode}`
                    : cand.extractedAirDate
                      ? cand.extractedAirDate
                      : cand.extractedTitle
                        ? cand.extractedTitle.slice(0, 32)
                        : "–"}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
