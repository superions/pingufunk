"use client";

import { useMemo, useState } from "react";
import { CopyPlus, Loader2, Play, Search } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { EmptyState } from "@/components/shared/empty-state";
import { apiFetch } from "@/lib/api-client";
import { CANONICAL_MATCHING_STRATEGIES } from "@/matching/ruleset-eval";
import { RulesetDryRunPreview, type DryRunResponse } from "./ruleset-json-help";
import {
  normalizeStrategy,
  safeParseFilters,
  safeParseSeasonMap,
  safeParseTitleRules,
  STRATEGY_LABELS,
  type RulesetRecord,
} from "./ruleset-types";

interface BundledRulesetsPanelProps {
  bundled: RulesetRecord[];
  writesEnabled: boolean;
  onClone: (rule: RulesetRecord) => void;
}

/** Read-only browser for the ~110 bundled rulesets with search, strategy filter, live dry-run, and 1-click clone. */
export function BundledRulesetsPanel({
  bundled,
  writesEnabled,
  onClone,
}: BundledRulesetsPanelProps) {
  const [query, setQuery] = useState("");
  const [strategyFilter, setStrategyFilter] = useState("");
  const [testingId, setTestingId] = useState<string | null>(null);
  const [dryRunResult, setDryRunResult] = useState<{ id: string; data: DryRunResponse } | null>(
    null
  );
  const [dryRunError, setDryRunError] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return bundled.filter((rs) => {
      if (strategyFilter && normalizeStrategy(rs.matchingStrategy) !== strategyFilter) return false;
      if (!q) return true;
      return (
        rs.topic.toLowerCase().includes(q) ||
        rs.showName.toLowerCase().includes(q) ||
        String(rs.tvdbId).includes(q)
      );
    });
  }, [bundled, query, strategyFilter]);

  const handleDryRun = async (rs: RulesetRecord) => {
    setTestingId(rs.id);
    setDryRunError(null);
    try {
      const data = await apiFetch<DryRunResponse>("/api/rulesets/test", {
        method: "POST",
        body: {
          topic: rs.topic,
          ...(rs.tvdbId > 0 ? { tvdbId: rs.tvdbId } : {}),
          priority: rs.priority ?? 0,
          matchingStrategy: normalizeStrategy(rs.matchingStrategy),
          seasonRegex: rs.seasonRegex ?? "",
          episodeRegex: rs.episodeRegex ?? "",
          seasonOffset: rs.seasonOffset ?? 0,
          episodeOffset: rs.episodeOffset ?? 0,
          staticSeason: rs.staticSeason ?? null,
          seasonMap: safeParseSeasonMap(rs.seasonMapJson ?? "{}") ?? {},
          extractField: rs.extractField ?? "title",
          filters: safeParseFilters(rs.filters) ?? [],
          titleRegexRules: safeParseTitleRules(rs.titleRegexRules) ?? [],
        },
      });
      setDryRunResult({ id: rs.id, data });
    } catch (err) {
      setDryRunError(err instanceof Error ? err.message : "Katalog-Test fehlgeschlagen.");
    } finally {
      setTestingId(null);
    }
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="p-4 flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <Input
              aria-label="Gebündelte Rulesets durchsuchen"
              placeholder="Topic, Show-Name oder TVDB-ID suchen…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="pl-9"
            />
          </div>
          <Select
            aria-label="Gebündelte Rulesets nach Strategie filtern"
            value={strategyFilter}
            onChange={(event) => setStrategyFilter(event.target.value)}
            className="w-auto min-w-[210px]"
          >
            <option value="">Alle Strategien</option>
            {CANONICAL_MATCHING_STRATEGIES.map((s) => (
              <option key={s} value={s}>
                {STRATEGY_LABELS[s]}
              </option>
            ))}
          </Select>
        </CardContent>
      </Card>

      {dryRunError && (
        <p role="alert" className="text-sm text-status-error">
          {dryRunError}
        </p>
      )}

      {dryRunResult && (
        <div className="space-y-1">
          <RulesetDryRunPreview dryRun={dryRunResult.data} />
        </div>
      )}

      <Card>
        <CardHeader className="pb-3">
          <CardTitle as="h2" className="text-base tabular-nums">
            Gebündelte Rulesets ({filtered.length} von {bundled.length})
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {filtered.length === 0 ? (
            <div className="p-6">
              <EmptyState
                title="Keine gebündelten Rulesets gefunden"
                description="Passe Suchbegriff oder Strategie-Filter an."
              />
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Topic</TableHead>
                  <TableHead>Show</TableHead>
                  <TableHead>TVDB-ID</TableHead>
                  <TableHead>Strategie</TableHead>
                  <TableHead className="text-right">Aktionen</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((rs) => {
                  const strat = normalizeStrategy(rs.matchingStrategy);
                  return (
                    <TableRow key={rs.id}>
                      <TableCell className="font-medium">{rs.topic}</TableCell>
                      <TableCell>{rs.showName}</TableCell>
                      <TableCell className="tabular-nums text-xs text-muted-foreground">
                        {rs.tvdbId > 0 ? rs.tvdbId : "—"}
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline">{STRATEGY_LABELS[strat]}</Badge>
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={testingId === rs.id}
                            onClick={() => void handleDryRun(rs)}
                          >
                            {testingId === rs.id ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Play className="w-3.5 h-3.5" />
                            )}
                            Testen
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="secondary"
                            disabled={!writesEnabled}
                            onClick={() => onClone(rs)}
                          >
                            <CopyPlus className="w-3.5 h-3.5" />
                            Als eigenes Ruleset übernehmen
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
