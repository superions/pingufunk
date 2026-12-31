"use client";

import { useMemo, useState } from "react";
import {
  Copy,
  Download,
  ExternalLink,
  Library,
  Pencil,
  Search,
  Settings2,
  Trash2,
} from "lucide-react";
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
import { TableSkeleton } from "@/components/shared/skeletons";
import { CANONICAL_MATCHING_STRATEGIES } from "@/matching/ruleset-eval";
import { normalizeStrategy, STRATEGY_LABELS, type RulesetRecord } from "./ruleset-types";

interface CustomRulesetsPanelProps {
  rulesets: RulesetRecord[];
  bundledCount: number;
  isLoading: boolean;
  writesEnabled: boolean;
  deleting: boolean;
  onEdit: (rs: RulesetRecord) => void;
  onDuplicate: (rs: RulesetRecord) => void;
  onExport: (rs: RulesetRecord) => void;
  onDelete: (rs: RulesetRecord) => void;
  onBrowseBundled: () => void;
}

/** Searchable, filterable custom rulesets table with edit, duplicate, JSON export, and delete controls. */
export function CustomRulesetsPanel({
  rulesets,
  bundledCount,
  isLoading,
  writesEnabled,
  deleting,
  onEdit,
  onDuplicate,
  onExport,
  onDelete,
  onBrowseBundled,
}: CustomRulesetsPanelProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [strategyFilter, setStrategyFilter] = useState("");

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return rulesets.filter((rs) => {
      if (strategyFilter && normalizeStrategy(rs.matchingStrategy) !== strategyFilter) return false;
      if (!q) return true;
      return (
        rs.topic.toLowerCase().includes(q) ||
        rs.showName.toLowerCase().includes(q) ||
        (rs.germanName?.toLowerCase().includes(q) ?? false) ||
        String(rs.tvdbId).includes(q)
      );
    });
  }, [rulesets, searchQuery, strategyFilter]);

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="p-4 flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <Input
              aria-label="Eigene Rulesets durchsuchen"
              placeholder="Topic, Show-Name oder TVDB-ID suchen…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pl-9"
            />
          </div>
          <Select
            aria-label="Nach Strategie filtern"
            value={strategyFilter}
            onChange={(e) => setStrategyFilter(e.target.value)}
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

      <Card>
        <CardHeader className="pb-3">
          <CardTitle as="h2" className="flex items-center gap-2 text-base tabular-nums">
            <Settings2 className="w-4 h-4" />
            {filtered.length} eigene Rulesets
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {isLoading ? (
            <div className="p-4">
              <TableSkeleton rows={4} columns={6} />
            </div>
          ) : filtered.length === 0 ? (
            <div className="p-6">
              <EmptyState
                icon={<Library className="w-5 h-5" />}
                title={
                  rulesets.length === 0
                    ? "Noch keine eigenen Rulesets vorhanden"
                    : "Keine passenden Rulesets gefunden"
                }
                description={
                  rulesets.length === 0
                    ? "Lege ein eigenes Ruleset an oder übernehme eine der gebündelten Vorlagen."
                    : "Passe Suchbegriff oder Strategie-Filter an."
                }
                action={
                  rulesets.length === 0 && bundledCount > 0 ? (
                    <Button type="button" variant="outline" onClick={onBrowseBundled}>
                      Gebündelte Rulesets ({bundledCount}) durchsuchen
                    </Button>
                  ) : undefined
                }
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
                  <TableHead>Aktualisiert</TableHead>
                  <TableHead className="text-right">Aktionen</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((rs) => {
                  const strat = normalizeStrategy(rs.matchingStrategy);
                  return (
                    <TableRow key={rs.id}>
                      <TableCell className="font-medium">
                        <span>{rs.topic}</span>
                        {rs.priority !== undefined && rs.priority !== 0 && (
                          <Badge variant="outline" className="ml-2 text-[10px] tabular-nums">
                            Prio {rs.priority}
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell>
                        <span>{rs.showName}</span>
                        {rs.germanName && (
                          <span className="text-muted-foreground text-xs block">
                            {rs.germanName}
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="tabular-nums">
                        <a
                          href={`https://thetvdb.com/?tab=series&id=${rs.tvdbId}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-primary hover:underline inline-flex items-center gap-1 text-xs"
                        >
                          {rs.tvdbId} <ExternalLink className="w-3 h-3" />
                        </a>
                      </TableCell>
                      <TableCell>
                        <Badge variant="secondary">{STRATEGY_LABELS[strat]}</Badge>
                      </TableCell>
                      <TableCell className="tabular-nums text-xs text-muted-foreground">
                        {rs.updatedAt
                          ? new Date(rs.updatedAt).toLocaleDateString("de-DE", {
                              day: "2-digit",
                              month: "2-digit",
                              year: "numeric",
                            })
                          : "—"}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex items-center gap-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            onClick={() => onEdit(rs)}
                            title="Bearbeiten / Testen"
                            aria-label={`Ruleset ${rs.topic} bearbeiten`}
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            disabled={!writesEnabled}
                            onClick={() => onDuplicate(rs)}
                            title="Duplizieren"
                            aria-label={`Ruleset ${rs.topic} duplizieren`}
                          >
                            <Copy className="w-3.5 h-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            onClick={() => onExport(rs)}
                            title="Als JSON exportieren"
                            aria-label={`Ruleset ${rs.topic} als JSON exportieren`}
                          >
                            <Download className="w-3.5 h-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            disabled={!writesEnabled || deleting}
                            onClick={() => onDelete(rs)}
                            title="Löschen"
                            aria-label={`Ruleset ${rs.topic} löschen`}
                          >
                            <Trash2 className="w-3.5 h-3.5 text-status-error" />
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
