"use client";

import { cn } from "@/lib/utils";

interface FilterPillOption<T extends string = string> {
  value: T;
  label: string;
  count?: number;
}

interface FilterPillGroupProps<T extends string> {
  options: ReadonlyArray<FilterPillOption<T>>;
  value: T;
  onChange: (next: T) => void;
  ariaLabel: string;
  className?: string;
}

/** Desktop segmented filter pill group with `tabular-nums` badges and `aria-pressed` semantics. */
export function FilterPillGroup<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className,
}: FilterPillGroupProps<T>) {
  return (
    <fieldset
      aria-label={ariaLabel}
      className={cn("flex flex-wrap items-center gap-1.5 border-0 p-0 m-0", className)}
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option.value)}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active
                ? "border-primary bg-primary text-primary-foreground shadow-xs"
                : "border-border bg-background text-muted-foreground hover:bg-accent hover:text-accent-foreground"
            )}
          >
            <span>{option.label}</span>
            {option.count !== undefined && (
              <span
                className={cn(
                  "rounded-full px-1.5 py-0.25 text-[11px] tabular-nums",
                  active
                    ? "bg-primary-foreground/20 text-primary-foreground"
                    : "bg-muted text-foreground"
                )}
              >
                {option.count}
              </span>
            )}
          </button>
        );
      })}
    </fieldset>
  );
}
