import { cn } from "@/lib/utils";

/** Animated desktop loading skeleton for KPI or content cards. */
export function CardSkeleton({
  count = 4,
  columns = 4,
  className,
}: {
  count?: number;
  columns?: 2 | 3 | 4;
  className?: string;
}) {
  const gridCols =
    columns === 2 ? "grid-cols-2" : columns === 3 ? "grid-cols-3" : "grid-cols-2 lg:grid-cols-4";
  return (
    <output aria-label="Inhalte werden geladen" className={cn("grid gap-4", gridCols, className)}>
      {Array.from({ length: count }).map((_, idx) => (
        <div
          key={idx}
          className="rounded-xl border border-border bg-card p-5 space-y-3 animate-pulse"
        >
          <div className="h-3.5 w-24 rounded bg-muted" />
          <div className="h-7 w-16 rounded bg-muted" />
          <div className="h-3 w-36 rounded bg-muted/70" />
        </div>
      ))}
    </output>
  );
}

/** Animated desktop loading skeleton for tabular lists. */
export function TableSkeleton({
  rows = 5,
  columns = 4,
  className,
}: {
  rows?: number;
  columns?: number;
  className?: string;
}) {
  return (
    <output
      aria-label="Tabelle wird geladen"
      className={cn(
        "block rounded-xl border border-border bg-card overflow-hidden animate-pulse",
        className
      )}
    >
      <div className="border-b border-border bg-muted/40 px-4 py-3 flex gap-4">
        {Array.from({ length: columns }).map((_, idx) => (
          <div key={idx} className="h-3.5 flex-1 rounded bg-muted" />
        ))}
      </div>
      <div className="divide-y divide-border">
        {Array.from({ length: rows }).map((_, r) => (
          <div key={r} className="px-4 py-3.5 flex items-center gap-4">
            {Array.from({ length: columns }).map((_, c) => (
              <div
                key={c}
                className={cn("h-4 rounded bg-muted/70", c === 0 ? "flex-[2]" : "flex-1")}
              />
            ))}
          </div>
        ))}
      </div>
    </output>
  );
}
