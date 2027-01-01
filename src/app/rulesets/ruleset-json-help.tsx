"use client";

import { CheckCircle2, XCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { RulesetDryRunCandidate } from "@/matching/ruleset-eval";

export interface DryRunResponse {
  topic: string;
  totalEvaluated: number;
  matchedCount: number;
  rejectedCount: number;
  candidates: Array<RulesetDryRunCandidate & { resolvedEpisode?: string }>;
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
            Typen: <code>ExactMatch</code>, <code>Contains</code>, <code>NotContains</code>,{" "}
            <code>Regex</code>, <code>NotRegex</code> (optional{" "}
            <code>{`"caseInsensitive": true`}</code>), <code>GreaterThan</code>,{" "}
            <code>LessThan</code> (Attribute: <code>channel</code>, <code>topic</code>,{" "}
            <code>title</code>, <code>description</code>, <code>duration</code>, <code>size</code>,{" "}
            <code>timestamp</code>, <code>url_website</code>). Bei <code>duration</code> gilt der
            Wert in Minuten.
          </p>
        </div>
        <div>
          <p className="font-medium text-foreground/90">titleRegexRules (JSON-Array)</p>
          <pre className="mt-1 overflow-x-auto rounded border bg-background p-2 font-mono text-[11px]">
            {`[{"type":"regex","field":"title","pattern":"^Tatort:\\\\s*(.+)"}]`}
          </pre>
          <p className="mt-1">
            Unterstützte Regeltypen:{" "}
            <code>{`{"type":"regex","field":"title","pattern":"..."}`}</code> und{" "}
            <code>{`{"type":"static","value":"..."}`}</code>.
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

/** Renders dry-run catalogue matches and rejection reasons inside RulesetEditorDialog. */
export function RulesetDryRunPreview({ dryRun }: { dryRun: DryRunResponse }) {
  return (
    <div className="rounded-md border bg-muted/30 p-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="font-medium">
          Dry-Run für &quot;{dryRun.topic}&quot; ({dryRun.totalEvaluated} Katalog-Einträge)
        </span>
        <div className="flex gap-1.5">
          <Badge variant="default">{dryRun.matchedCount} Treffer</Badge>
          <Badge variant="outline">{dryRun.rejectedCount} Abgelehnt</Badge>
        </div>
      </div>
      {dryRun.candidates.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          Keine Katalog-Einträge für dieses Topic gefunden.
        </p>
      ) : (
        <div className="max-h-52 overflow-y-auto divide-y rounded border bg-background text-xs">
          {dryRun.candidates.map((cand, idx) => (
            <div
              key={`${cand.channel}-${cand.title}-${idx}`}
              className="flex items-start justify-between gap-2 px-3 py-2"
            >
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-1.5">
                  {cand.matched ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5 text-destructive shrink-0" />
                  )}
                  <Badge variant="outline" className="text-[11px]">
                    {cand.channel}
                  </Badge>
                  <span className="font-medium truncate">{cand.title}</span>
                </div>
                {cand.resolvedEpisode && (
                  <p className="text-emerald-700 dark:text-emerald-400 pl-5 font-medium">
                    Snapshot-Zuordnung: {cand.resolvedEpisode}
                  </p>
                )}
                {cand.rejectionReason && (
                  <p className="text-destructive pl-5">{cand.rejectionReason}</p>
                )}
              </div>
              <div className="shrink-0 font-mono text-[11px] text-muted-foreground">
                {cand.season !== null && cand.episode !== null
                  ? `S${String(cand.season).padStart(2, "0")}E${String(cand.episode).padStart(2, "0")}`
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
