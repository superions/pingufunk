import { cn } from "@/lib/utils";

type ProgressVariant = "info" | "warning" | "success" | "error" | "default";

const BAR_COLORS: Record<ProgressVariant, string> = {
  default: "bg-primary",
  info: "bg-status-info",
  warning: "bg-status-warning",
  success: "bg-status-success",
  error: "bg-status-error",
};

interface ProgressBarProps {
  value: number;
  label?: string;
  ariaLabel?: string;
  showPercent?: boolean;
  indeterminate?: boolean;
  variant?: ProgressVariant;
  className?: string;
}

/** Accessible linear progress bar with semantic status color tokens, indeterminate mode, and `tabular-nums`. */
export function ProgressBar({
  value,
  label,
  ariaLabel,
  showPercent = false,
  indeterminate = false,
  variant = "info",
  className,
}: ProgressBarProps) {
  const clamped = Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : 0;
  return (
    <div className={cn("space-y-1", className)}>
      {(label || showPercent) && (
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          {label && <span className="truncate">{label}</span>}
          {showPercent && (
            <span className="tabular-nums font-medium text-foreground">{clamped}%</span>
          )}
        </div>
      )}
      <div className="relative h-2 w-full overflow-hidden rounded-full bg-muted">
        <progress
          aria-label={ariaLabel ?? label ?? "Fortschritt"}
          value={indeterminate ? undefined : clamped}
          max={100}
          className="sr-only"
        />
        <div
          aria-hidden="true"
          className={cn(
            "h-full rounded-full transition-[width] duration-300",
            BAR_COLORS[variant],
            indeterminate && "w-1/2 animate-pulse"
          )}
          style={indeterminate ? undefined : { width: `${clamped}%` }}
        />
      </div>
    </div>
  );
}
