"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Plus, RefreshCw, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { FilterPillGroup } from "@/components/shared/filter-pill-group";
import { PageHeader } from "@/components/shared/page-header";
import { TableSkeleton } from "@/components/shared/skeletons";
import { useToast } from "@/components/shared/toast-provider";
import { useWritesEnabled } from "@/contexts/live-events-context";
import { useLocale } from "@/contexts/locale-context";
import { apiFetch } from "@/lib/api-client";
import {
  parseRulesetDraftParams,
  RULESET_DRAFT_QUERY_KEYS,
  type RulesetDraft,
} from "@/lib/ruleset-draft";
import { BundledRulesetsPanel } from "./bundled-rulesets-panel";
import { CustomRulesetsPanel } from "./custom-rulesets-panel";
import { RulesetEditorDialog } from "./ruleset-editor-dialog";
import {
  buildSingleRulesetExportPayload,
  parseSingleRulesetImport,
  type RulesetRecord,
} from "./ruleset-types";

type RulesetTab = "custom" | "bundled";

export default function RulesetsPage() {
  const { t } = useLocale();
  const writesEnabled = useWritesEnabled();
  const { pushToast } = useToast();
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const [activeTab, setActiveTab] = useState<RulesetTab>("custom");
  const [userRulesets, setUserRulesets] = useState<RulesetRecord[]>([]);
  const [bundledRulesets, setBundledRulesets] = useState<RulesetRecord[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<RulesetRecord | null>(null);
  const [editorState, setEditorState] = useState<{
    open: boolean;
    ruleset: RulesetRecord | null;
    draft: RulesetDraft | null;
    template: RulesetRecord | null;
  }>({ open: false, ruleset: null, draft: null, template: null });

  const closeEditor = useCallback(() => {
    setEditorState({ open: false, ruleset: null, draft: null, template: null });
  }, []);

  const fetchRulesets = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const data = await apiFetch<unknown>("/api/rulesets?includeBundled=1");
      const list = Array.isArray(data) ? (data as RulesetRecord[]) : [];
      setUserRulesets(list.filter((rs) => rs.source !== "bundled" && !rs.readOnly));
      setBundledRulesets(list.filter((rs) => rs.source === "bundled" || rs.readOnly === true));
    } catch {
      setError("Die Rulesets konnten nicht geladen werden. Bitte erneut versuchen.");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchRulesets();
  }, [fetchRulesets]);

  // Read optional ?tab=bundled and ?draft=1 deep-links client-side (zero writes on mount).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("tab") === "bundled") setActiveTab("bundled");

    const draft = parseRulesetDraftParams(window.location.search);
    if (!draft) return;
    setActiveTab("custom");
    setEditorState({ open: true, ruleset: null, draft, template: null });
    for (const key of RULESET_DRAFT_QUERY_KEYS) params.delete(key);
    const nextSearch = params.toString();
    window.history.replaceState(
      window.history.state,
      "",
      nextSearch ? `${window.location.pathname}?${nextSearch}` : window.location.pathname
    );
  }, []);

  const switchTab = (next: RulesetTab) => {
    setActiveTab(next);
    const params = new URLSearchParams(window.location.search);
    if (next === "bundled") params.set("tab", "bundled");
    else params.delete("tab");
    const nextSearch = params.toString();
    window.history.replaceState(
      window.history.state,
      "",
      nextSearch ? `${window.location.pathname}?${nextSearch}` : window.location.pathname
    );
  };

  const handleDeleteConfirm = async () => {
    if (!deleteTarget || deleting || !writesEnabled) return;
    setDeleting(true);
    setError(null);
    const topicLabel = deleteTarget.topic;
    try {
      await apiFetch(`/api/rulesets?id=${encodeURIComponent(deleteTarget.id)}`, {
        method: "DELETE",
      });
      setDeleteTarget(null);
      await fetchRulesets();
      pushToast({
        title: "Ruleset gelöscht",
        description: `„${topicLabel}“ wurde entfernt.`,
        variant: "success",
      });
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : "Das Ruleset konnte nicht gelöscht werden. Der gespeicherte Stand wurde nicht bestätigt.";
      setError(msg);
      pushToast({ title: "Löschen fehlgeschlagen", description: msg, variant: "error" });
    } finally {
      setDeleting(false);
    }
  };

  const handleExportOne = (rs: RulesetRecord) => {
    const payload = buildSingleRulesetExportPayload(rs);
    const slug =
      rs.topic
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || "ruleset";
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `pingufunk-ruleset-${slug}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
    pushToast({
      title: "Ruleset exportiert",
      description: `JSON-Vorlage für „${rs.topic}“ heruntergeladen.`,
      variant: "info",
    });
  };

  const handleImportFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const parsed = parseSingleRulesetImport(await file.text());
      if (!parsed) {
        pushToast({
          title: "Ungültige Ruleset-JSON-Datei",
          description: "Erwartet mindestens gültiges 'topic' und positive 'tvdbId'.",
          variant: "error",
        });
        return;
      }
      setActiveTab("custom");
      setEditorState({ open: true, ruleset: null, draft: null, template: parsed });
      pushToast({
        title: "Vorlage geladen",
        description: `„${parsed.topic}“ im Editor geöffnet — bitte prüfen und speichern.`,
        variant: "info",
      });
    } catch {
      pushToast({
        title: "Import fehlgeschlagen",
        description: "Datei konnte nicht gelesen werden.",
        variant: "error",
      });
    }
  };

  const handleCloneTemplate = (rs: RulesetRecord) => {
    setEditorState({
      open: true,
      ruleset: null,
      draft: null,
      template: { ...rs, id: "", source: "user", readOnly: false },
    });
  };

  const handleEditorSaved = useCallback(async () => {
    await fetchRulesets();
    pushToast({ title: "Ruleset gespeichert", variant: "success" });
  }, [fetchRulesets, pushToast]);

  return (
    <div className="p-4 md:p-6 lg:p-8 max-w-6xl mx-auto space-y-6">
      <PageHeader
        title={t("rulesets.title")}
        description={t("rulesets.description")}
        actions={
          <>
            <input
              ref={importInputRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(event) => void handleImportFile(event)}
            />
            <Button
              type="button"
              disabled={!writesEnabled}
              title={!writesEnabled ? t("maintenance.disabledTooltip") : undefined}
              onClick={() =>
                setEditorState({ open: true, ruleset: null, draft: null, template: null })
              }
            >
              <Plus className="w-4 h-4" />
              {t("rulesets.new")}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={!writesEnabled}
              title={!writesEnabled ? t("maintenance.disabledTooltip") : undefined}
              onClick={() => importInputRef.current?.click()}
            >
              <Upload className="w-4 h-4" />
              {t("rulesets.importJson")}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => void fetchRulesets()}
              disabled={isLoading}
            >
              <RefreshCw className={`w-4 h-4 ${isLoading ? "animate-spin" : ""}`} />
              {t("common.refresh")}
            </Button>
          </>
        }
      />

      <FilterPillGroup
        ariaLabel="Ruleset-Ansicht"
        value={activeTab}
        onChange={switchTab}
        options={[
          { value: "custom", label: t("rulesets.tabCustom"), count: userRulesets.length },
          { value: "bundled", label: t("rulesets.tabBundled"), count: bundledRulesets.length },
        ]}
      />

      {error && (
        <p role="alert" className="text-sm text-status-error">
          {error}
        </p>
      )}

      {activeTab === "bundled" ? (
        isLoading ? (
          <TableSkeleton rows={6} columns={5} />
        ) : (
          <BundledRulesetsPanel
            bundled={bundledRulesets}
            writesEnabled={writesEnabled}
            onClone={handleCloneTemplate}
          />
        )
      ) : (
        <CustomRulesetsPanel
          rulesets={userRulesets}
          bundledCount={bundledRulesets.length}
          isLoading={isLoading}
          writesEnabled={writesEnabled}
          deleting={deleting}
          onEdit={(rs) => setEditorState({ open: true, ruleset: rs, draft: null, template: null })}
          onDuplicate={handleCloneTemplate}
          onExport={handleExportOne}
          onDelete={setDeleteTarget}
          onBrowseBundled={() => switchTab("bundled")}
        />
      )}

      <RulesetEditorDialog
        open={editorState.open}
        initial={editorState.ruleset}
        draft={editorState.draft}
        template={editorState.template}
        writesEnabled={writesEnabled}
        onClose={closeEditor}
        onSaved={handleEditorSaved}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null);
        }}
        title="Ruleset löschen?"
        description={`Möchtest du das Ruleset für „${deleteTarget?.topic ?? ""}“ wirklich löschen? Diese Aktion kann nicht rückgängig gemacht werden.`}
        confirmLabel="Löschen"
        destructive
        busy={deleting}
        onConfirm={handleDeleteConfirm}
      />
    </div>
  );
}
