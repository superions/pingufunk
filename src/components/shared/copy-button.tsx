"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/contexts/locale-context";
import { cn } from "@/lib/utils";

interface CopyButtonProps {
  value: string;
  label?: string;
  copiedLabel?: string;
  size?: "sm" | "default" | "icon";
  variant?: "outline" | "ghost" | "secondary";
  className?: string;
}

/** One-click clipboard button with timed confirmation state and graceful fallback. */
export function CopyButton({
  value,
  label,
  copiedLabel,
  size = "sm",
  variant = "outline",
  className,
}: CopyButtonProps) {
  const { t } = useLocale();
  const resolvedLabel = label ?? t("common.copy");
  const resolvedCopiedLabel = copiedLabel ?? t("common.copied");
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    let copiedOk = false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        copiedOk = true;
      }
    } catch {
      /* Fall through to non-HTTPS LAN textarea fallback below. */
    }
    if (!copiedOk && typeof document !== "undefined") {
      const textarea = document.createElement("textarea");
      textarea.value = value;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      textarea.style.pointerEvents = "none";
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      try {
        copiedOk = document.execCommand("copy");
      } catch {
        copiedOk = false;
      } finally {
        document.body.removeChild(textarea);
      }
    }
    if (!copiedOk) return;
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 2_000);
  };

  return (
    <Button
      type="button"
      variant={variant}
      size={size}
      onClick={() => void handleCopy()}
      aria-label={size === "icon" ? (copied ? resolvedCopiedLabel : resolvedLabel) : undefined}
      className={cn(copied && "border-status-success-border text-status-success", className)}
    >
      {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      {size !== "icon" && <span>{copied ? resolvedCopiedLabel : resolvedLabel}</span>}
    </Button>
  );
}
