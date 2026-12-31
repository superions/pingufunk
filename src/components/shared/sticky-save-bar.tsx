"use client";

import { Loader2, RotateCcw, Save } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/contexts/locale-context";
import { cn } from "@/lib/utils";

interface StickySaveBarProps {
  dirtyCount: number;
  isSaving?: boolean;
  disabled?: boolean;
  summary?: string;
  onSave: () => void;
  onDiscard: () => void;
  className?: string;
}

/** Sticky desktop footer bar surfacing unsaved draft count with one-click save or discard. */
export function StickySaveBar({
  dirtyCount,
  isSaving = false,
  disabled = false,
  summary,
  onSave,
  onDiscard,
  className,
}: StickySaveBarProps) {
  const { t } = useLocale();
  if (dirtyCount <= 0) return null;

  return (
    <section
      aria-label={t("common.unsavedAria")}
      className={cn(
        "sticky bottom-4 z-30 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-status-warning-border bg-card/95 px-4 py-3 shadow-lg backdrop-blur-xs",
        className
      )}
    >
      <div className="min-w-0">
        <p className="text-sm font-medium text-foreground">
          <span className="tabular-nums">{dirtyCount}</span>{" "}
          {dirtyCount === 1 ? t("common.unsavedOne") : t("common.unsavedMany")}
        </p>
        {summary && <p className="text-xs text-muted-foreground truncate">{summary}</p>}
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <Button type="button" variant="outline" size="sm" disabled={isSaving} onClick={onDiscard}>
          <RotateCcw className="h-3.5 w-3.5" />
          {t("common.discard")}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={disabled || isSaving}
          aria-busy={isSaving}
          onClick={onSave}
        >
          {isSaving ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          {t("common.saveChanges")}
        </Button>
      </div>
    </section>
  );
}
