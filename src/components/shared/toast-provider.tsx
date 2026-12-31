"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from "lucide-react";
import { cn } from "@/lib/utils";

type ToastVariant = "success" | "error" | "warning" | "info";

export interface ToastInput {
  title: string;
  description?: string;
  variant?: ToastVariant;
  durationMs?: number;
  action?: { label: string; onClick: () => void };
}

interface ToastItem extends Required<Pick<ToastInput, "title" | "variant">> {
  id: string;
  description?: string;
  action?: { label: string; onClick: () => void };
}

interface ToastContextValue {
  pushToast: (input: ToastInput) => string;
  dismissToast: (id: string) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);
const MAX_VISIBLE_TOASTS = 4;

const VARIANT_STYLES: Record<ToastVariant, { box: string; icon: typeof Info }> = {
  success: {
    box: "border-status-success-border bg-status-success-surface text-status-success",
    icon: CheckCircle2,
  },
  error: {
    box: "border-status-error-border bg-status-error-surface text-status-error",
    icon: AlertCircle,
  },
  warning: {
    box: "border-status-warning-border bg-status-warning-surface text-status-warning",
    icon: AlertTriangle,
  },
  info: {
    box: "border-status-info-border bg-status-info-surface text-status-info",
    icon: Info,
  },
};

/** Global desktop toast provider with an accessible `aria-live="polite"` region. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const seq = useRef(0);

  const dismissToast = useCallback((id: string) => {
    const timer = timers.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pushToast = useCallback(
    (input: ToastInput) => {
      const id = `toast-${++seq.current}`;
      const variant: ToastVariant = input.variant ?? "info";
      const durationMs = input.durationMs ?? (variant === "error" ? 8_000 : 5_000);
      const next: ToastItem = {
        id,
        title: input.title,
        variant,
        ...(input.description ? { description: input.description } : {}),
        ...(input.action ? { action: input.action } : {}),
      };
      setToasts((prev) => {
        const overflow =
          prev.length >= MAX_VISIBLE_TOASTS
            ? prev.slice(0, prev.length - MAX_VISIBLE_TOASTS + 1)
            : [];
        for (const evicted of overflow) {
          const t = timers.current.get(evicted.id);
          if (t) {
            clearTimeout(t);
            timers.current.delete(evicted.id);
          }
        }
        return [...prev.slice(-(MAX_VISIBLE_TOASTS - 1)), next];
      });
      if (durationMs > 0) {
        const timer = setTimeout(() => dismissToast(id), durationMs);
        timers.current.set(id, timer);
      }
      return id;
    },
    [dismissToast]
  );

  useEffect(() => {
    const activeTimers = timers.current;
    return () => {
      for (const timer of activeTimers.values()) clearTimeout(timer);
      activeTimers.clear();
    };
  }, []);

  const value = useMemo(() => ({ pushToast, dismissToast }), [pushToast, dismissToast]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <section
        aria-label="Benachrichtigungen"
        aria-live="polite"
        aria-relevant="additions text"
        className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-96 max-w-[calc(100vw-2rem)] flex-col gap-2"
      >
        {toasts.map((toast) => {
          const { box, icon: Icon } = VARIANT_STYLES[toast.variant];
          return (
            <div
              key={toast.id}
              role={toast.variant === "error" ? "alert" : undefined}
              className={cn(
                "pointer-events-auto flex items-start gap-3 rounded-lg border px-4 py-3 shadow-md backdrop-blur-xs",
                box
              )}
            >
              <Icon className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="min-w-0 flex-1 space-y-1">
                <p className="text-sm font-medium leading-snug">{toast.title}</p>
                {toast.description && (
                  <p className="text-xs opacity-90 leading-relaxed">{toast.description}</p>
                )}
                {toast.action && (
                  <button
                    type="button"
                    onClick={() => {
                      toast.action?.onClick();
                      dismissToast(toast.id);
                    }}
                    className="mt-1 text-xs font-semibold underline underline-offset-2 hover:opacity-80 cursor-pointer"
                  >
                    {toast.action.label}
                  </button>
                )}
              </div>
              <button
                type="button"
                aria-label="Benachrichtigung schließen"
                onClick={() => dismissToast(toast.id)}
                className="rounded p-0.5 opacity-75 hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          );
        })}
      </section>
    </ToastContext.Provider>
  );
}

const NOOP_TOAST: ToastContextValue = {
  pushToast: () => "",
  dismissToast: () => {},
};

export function useToast(): ToastContextValue {
  return useContext(ToastContext) ?? NOOP_TOAST;
}
