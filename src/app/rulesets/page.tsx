"use client";

import { useCallback, useState, useEffect, useMemo } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api-client";
import { Input } from "@/components/ui/input";
import {
  RefreshCw,
  Search,
  Settings2,
  Trash2,
  ExternalLink,
  Pencil,
  Plus,
  Copy,
  BookOpen,
} from "lucide-react";
import {
  RulesetEditorDialog,
  STRATEGY_LABELS,
  type BundledRulesetRecord,
  type RulesetRecord,
} from "./ruleset-editor-dialog";
import {
  parseRulesetDraftParams,
  RULESET_DRAFT_QUERY_KEYS,
  type RulesetDraft,
} from "@/lib/ruleset-draft";
import type { CanonicalMatchingStrategy } from "@/matching/ruleset-eval";

export default function RulesetsPage() {
  const [rulesets, setRulesets] = useState<RulesetRecord[]>([]);
  const [bundledRulesets, setBundledRulesets] = useState<BundledRulesetRecord[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [editorState, setEditorState] = useState<{
    open: boolean;
    ruleset: RulesetRecord | null;
    draft: RulesetDraft | null;
    bundledTemplate: BundledRulesetRecord | null;
  }>({
    open: false,
    ruleset: null,
    draft: null,
    bundledTemplate: null,
  });

  const closeEditor = useCallback(() => {
    setEditorState({ open: false, ruleset: null, draft: null, bundledTemplate: null });
  }, []);
  const [deleteConfirm, setDeleteConfirm] = useState<{
    show: boolean;
    ruleset: RulesetRecord | null;
  }>({
    show: false,
    ruleset: null,
  });

  const fetchRulesets = async () => {
    setIsLoading(true);
    setError(null);
    try {
      const data = await apiFetch<unknown>("/api/rulesets?includeBundled=1");
      if (Array.isArray(data)) {
        setRulesets(data as RulesetRecord[]);
        setBundledRulesets([]);
      } else if (data && typeof data === "object") {
        const payload = data as { custom?: unknown; bundled?: unknown };
        setRulesets(Array.isArray(payload.custom) ? (payload.custom as RulesetRecord[]) : []);
        setBundledRulesets(
          Array.isArray(payload.bundled) ? (payload.bundled as BundledRulesetRecord[]) : []
        );
      } else {
        setRulesets([]);
        setBundledRulesets([]);
      }
    } catch {
      setError("Die Rulesets konnten nicht geladen werden. Bitte erneut versuchen.");
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    void fetchRulesets();
  }, []);

  // Read optional ?draft=1 params client-side (Next 16 static-build safe, zero writes).
  useEffect(() => {
    const draft = parseRulesetDraftParams(window.location.search);
    if (!draft) return;
    setEditorState({ open: true, ruleset: null, draft, bundledTemplate: null });
    const nextParams = new URLSearchParams(window.location.search);
    for (const key of RULESET_DRAFT_QUERY_KEYS) {
      nextParams.delete(key);
    }
    const nextSearch = nextParams.toString();
    const cleanUrl = nextSearch
      ? `${window.location.pathname}?${nextSearch}`
      : window.location.pathname;
    window.history.replaceState(window.history.state, "", cleanUrl);
  }, []);

  const filteredRulesets = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return rulesets;
    return rulesets.filter(
      (rs) =>
        rs.topic.toLowerCase().includes(query) ||
        rs.showName.toLowerCase().includes(query) ||
        (rs.germanName && rs.germanName.toLowerCase().includes(query)) ||
        String(rs.tvdbId).includes(query)
    );
  }, [searchQuery, rulesets]);

  const filteredBundled = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return bundledRulesets;
    return bundledRulesets.filter(
      (rs) =>
        rs.topic.toLowerCase().includes(query) ||
        rs.showName.toLowerCase().includes(query) ||
        (rs.tvdbId !== null && String(rs.tvdbId).includes(query))
    );
  }, [searchQuery, bundledRulesets]);

  const handleDeleteConfirm = async () => {
    if (!deleteConfirm.ruleset) return;
    setError(null);

    try {
      await apiFetch(`/api/rulesets?id=${encodeURIComponent(deleteConfirm.ruleset.id)}`, {
        method: "DELETE",
      });
      await fetchRulesets();
    } catch {
      setError(
        "Das Ruleset konnte nicht gelöscht werden. Der gespeicherte Stand wurde nicht bestätigt."
      );
    } finally {
      setDeleteConfirm({ show: false, ruleset: null });
    }
  };

  const getStrategyBadge = (strategy: string) => {
    const normalized = strategy === "ByAirDate" ? "ItemTitleEqualsAirdate" : strategy;
    if (normalized in STRATEGY_LABELS) {
      const variant =
        normalized === "SeasonAndEpisodeNumber" || normalized === "ByAbsoluteEpisodeNumber"
          ? "outline"
          : normalized === "ItemTitleEqualsAirdate"
            ? "default"
            : "secondary";
      return (
        <Badge variant={variant}>{STRATEGY_LABELS[normalized as CanonicalMatchingStrategy]}</Badge>
      );
    }
    return <Badge variant="outline">{strategy}</Badge>;
  };

  return (
    <div className="p-4 md:p-6 lg:p-8 max-w-6xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Rulesets</h1>
          <p className="text-muted-foreground text-sm">
            Eigene und gebündelte Matching-Regeln für Mediathek-Shows
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            onClick={() =>
              setEditorState({ open: true, ruleset: null, draft: null, bundledTemplate: null })
            }
          >
            <Plus className="w-4 h-4 mr-2" />
            Neues Ruleset
          </Button>
          <Button variant="outline" onClick={() => void fetchRulesets()} disabled={isLoading}>
            <RefreshCw className={`w-4 h-4 mr-2 ${isLoading ? "animate-spin" : ""}`} />
            Aktualisieren
          </Button>
        </div>
      </div>

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}

      <Card>
        <CardContent className="p-4">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <Input
              aria-label="Rulesets durchsuchen"
              placeholder="Topic, Show-Name oder TVDB-ID durchsuchen..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pl-10"
            />
          </div>
        </CardContent>
      </Card>

      <Tabs defaultValue="custom" className="space-y-4">
        <TabsList>
          <TabsTrigger value="custom">Eigene Rulesets ({filteredRulesets.length})</TabsTrigger>
          <TabsTrigger value="bundled">Gebündelte Rulesets ({filteredBundled.length})</TabsTrigger>
        </TabsList>

        <TabsContent value="custom">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Settings2 className="w-5 h-5" />
                {filteredRulesets.length} Eigene Rulesets
              </CardTitle>
            </CardHeader>
            <CardContent>
              {isLoading ? (
                <p className="text-muted-foreground text-center py-8">Laden...</p>
              ) : !error && filteredRulesets.length === 0 ? (
                <p className="text-muted-foreground text-center py-8">
                  {rulesets.length === 0
                    ? "Keine eigenen Rulesets vorhanden. Lege ein neues Ruleset an oder kopiere eine gebündelte Vorlage."
                    : "Keine eigenen Rulesets gefunden für diese Suche."}
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Topic</TableHead>
                        <TableHead>Show</TableHead>
                        <TableHead>TVDB ID</TableHead>
                        <TableHead>Strategie</TableHead>
                        <TableHead>Aktualisiert</TableHead>
                        <TableHead className="w-28 text-right">Aktionen</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredRulesets.map((rs) => (
                        <TableRow key={rs.id}>
                          <TableCell className="font-medium">{rs.topic}</TableCell>
                          <TableCell>
                            <div>
                              <span>{rs.showName}</span>
                              {rs.germanName && (
                                <span className="text-muted-foreground text-sm block">
                                  {rs.germanName}
                                </span>
                              )}
                            </div>
                          </TableCell>
                          <TableCell>
                            <a
                              href={`https://thetvdb.com/?tab=series&id=${rs.tvdbId}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-primary hover:underline inline-flex items-center gap-1"
                            >
                              {rs.tvdbId} <ExternalLink className="w-3 h-3" />
                            </a>
                          </TableCell>
                          <TableCell>{getStrategyBadge(rs.matchingStrategy)}</TableCell>
                          <TableCell>
                            {new Date(rs.updatedAt).toLocaleDateString("de-DE", {
                              day: "2-digit",
                              month: "2-digit",
                              year: "numeric",
                            })}
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="inline-flex items-center gap-1">
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() =>
                                  setEditorState({
                                    open: true,
                                    ruleset: rs,
                                    draft: null,
                                    bundledTemplate: null,
                                  })
                                }
                                title="Bearbeiten"
                                aria-label={`Ruleset ${rs.topic} bearbeiten`}
                              >
                                <Pencil className="w-4 h-4" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => setDeleteConfirm({ show: true, ruleset: rs })}
                                title="Löschen"
                                aria-label={`Ruleset ${rs.topic} löschen`}
                              >
                                <Trash2 className="w-4 h-4 text-destructive" />
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="bundled">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <BookOpen className="w-5 h-5" />
                {filteredBundled.length} Gebündelte Rulesets (Schreibgeschützt)
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <p className="text-xs text-muted-foreground">
                Gebündelte Rulesets stammen aus <code>data/rulesets.json</code> (bzw. optionaler{" "}
                <code>RULESETS_URL</code>). Eigene Rulesets haben bei gleichem Topic automatisch
                Vorrang.
              </p>
              {isLoading ? (
                <p className="text-muted-foreground text-center py-8">Laden...</p>
              ) : filteredBundled.length === 0 ? (
                <p className="text-muted-foreground text-center py-8">
                  Keine gebündelten Rulesets für diese Suche gefunden.
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Topic</TableHead>
                        <TableHead>Show</TableHead>
                        <TableHead>TVDB ID</TableHead>
                        <TableHead>Strategie</TableHead>
                        <TableHead className="w-44 text-right">Aktion</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredBundled.map((rs) => (
                        <TableRow key={`bundled-${rs.id}-${rs.topic}`}>
                          <TableCell className="font-medium">{rs.topic}</TableCell>
                          <TableCell>{rs.showName}</TableCell>
                          <TableCell>
                            {rs.tvdbId ? (
                              <a
                                href={`https://thetvdb.com/?tab=series&id=${rs.tvdbId}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-primary hover:underline inline-flex items-center gap-1"
                              >
                                {rs.tvdbId} <ExternalLink className="w-3 h-3" />
                              </a>
                            ) : (
                              "—"
                            )}
                          </TableCell>
                          <TableCell>{getStrategyBadge(rs.matchingStrategy)}</TableCell>
                          <TableCell className="text-right">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() =>
                                setEditorState({
                                  open: true,
                                  ruleset: null,
                                  draft: null,
                                  bundledTemplate: rs,
                                })
                              }
                            >
                              <Copy className="w-3.5 h-3.5 mr-1.5" />
                              Kopieren &amp; anpassen
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <RulesetEditorDialog
        open={editorState.open}
        initial={editorState.ruleset}
        draft={editorState.draft}
        bundledTemplate={editorState.bundledTemplate}
        onClose={closeEditor}
        onSaved={fetchRulesets}
      />

      <AlertDialog
        open={deleteConfirm.show}
        onOpenChange={(open) => !open && setDeleteConfirm({ show: false, ruleset: null })}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Ruleset löschen?</AlertDialogTitle>
            <AlertDialogDescription>
              Möchtest du das Ruleset für &quot;{deleteConfirm.ruleset?.topic}&quot; wirklich
              löschen? Diese Aktion kann nicht rückgängig gemacht werden.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Abbrechen</AlertDialogCancel>
            <AlertDialogAction onClick={() => void handleDeleteConfirm()}>
              Löschen
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
