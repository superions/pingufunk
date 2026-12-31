"use client";

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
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
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface ConfirmCheckboxOption {
  id: string;
  label: string;
  checkedHint?: string;
  uncheckedHint?: string;
  defaultChecked?: boolean;
}

interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: "default" | "destructive";
  destructive?: boolean;
  busy?: boolean;
  checkboxOption?: ConfirmCheckboxOption;
  onConfirm: (checked: boolean) => void | Promise<void>;
}

/**
 * Reusable Radix confirmation dialog with destructive styling, async pending protection,
 * and optional opt-in checkbox (e.g. `delFiles` disk deletion).
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = "Bestätigen",
  cancelLabel = "Abbrechen",
  variant = "default",
  destructive = false,
  busy = false,
  checkboxOption,
  onConfirm,
}: ConfirmDialogProps) {
  const [checked, setChecked] = useState(Boolean(checkboxOption?.defaultChecked));
  const isDestructive = destructive || variant === "destructive";

  useEffect(() => {
    if (!open) {
      setChecked(Boolean(checkboxOption?.defaultChecked));
    }
  }, [open, checkboxOption?.defaultChecked]);

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {checkboxOption && (
          <div className="rounded-md border p-3 space-y-1.5">
            <label
              htmlFor={checkboxOption.id}
              className="flex items-center gap-2 text-sm font-medium cursor-pointer"
            >
              <input
                id={checkboxOption.id}
                type="checkbox"
                className="h-4 w-4 rounded border cursor-pointer"
                checked={checked}
                onChange={(event) => setChecked(event.target.checked)}
              />
              {checkboxOption.label}
            </label>
            {(checked ? checkboxOption.checkedHint : checkboxOption.uncheckedHint) && (
              <p className="text-xs text-muted-foreground">
                {checked ? checkboxOption.checkedHint : checkboxOption.uncheckedHint}
              </p>
            )}
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{cancelLabel}</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={(event) => {
              event.preventDefault();
              void onConfirm(checked);
            }}
            className={cn(isDestructive && buttonVariants({ variant: "destructive" }))}
          >
            {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
