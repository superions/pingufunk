"use client";

import { AlertCircle, CheckCircle2, X } from "lucide-react";
import { Button } from "@/components/ui/button";

export interface SettingsSaveFeedback {
  error: boolean;
  message: string;
}

/** Sticky viewport-visible feedback banner for settings save outcomes using semantic status tokens. */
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
          ? "sticky top-3 z-20 flex items-start justify-between gap-3 rounded-lg border border-status-error-border bg-status-error-surface px-4 py-3 text-sm text-status-error shadow-md backdrop-blur"
          : "sticky top-3 z-20 flex items-start justify-between gap-3 rounded-lg border border-status-success-border bg-status-success-surface px-4 py-3 text-sm text-status-success shadow-md backdrop-blur"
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
