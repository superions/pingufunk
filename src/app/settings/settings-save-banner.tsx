"use client";

import { AlertCircle, CheckCircle2, X } from "lucide-react";
import { Button } from "@/components/ui/button";

export interface SettingsSaveFeedback {
  error: boolean;
  message: string;
}

/** Sticky viewport-visible feedback banner for settings save outcomes without extra toast packages. */
export function SettingsSaveBanner({
  feedback,
  onDismiss,
}: {
  feedback: SettingsSaveFeedback | null;
  onDismiss: () => void;
}) {
  if (!feedback) return null;

  return (
    <div
      role={feedback.error ? "alert" : "status"}
      className={
        feedback.error
          ? "sticky top-3 z-20 flex items-start justify-between gap-3 rounded-lg border border-destructive/40 bg-background/95 px-4 py-3 text-sm text-destructive shadow-md backdrop-blur"
          : "sticky top-3 z-20 flex items-start justify-between gap-3 rounded-lg border border-emerald-500/40 bg-background/95 px-4 py-3 text-sm text-emerald-700 shadow-md backdrop-blur dark:text-emerald-300"
      }
    >
      <div className="flex items-start gap-2.5">
        {feedback.error ? (
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
        ) : (
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
        )}
        <span>{feedback.message}</span>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-6 w-6 shrink-0 p-0"
        aria-label="Hinweis schließen"
        onClick={onDismiss}
      >
        <X className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
}
