"use client";

import { FormEvent, Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Eye, EyeOff, Loader2, Lock, LogIn, ShieldCheck } from "lucide-react";
import { Brand } from "@/components/brand";
import { LocaleToggle } from "@/components/shared/locale-toggle";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useLocale } from "@/contexts/locale-context";
import { ApiClientError, apiFetch } from "@/lib/api-client";
import { sanitizeNextPath } from "@/lib/ui-redirect";

function parseRetryAfterSeconds(headers: Headers): number {
  const raw = headers.get("retry-after")?.trim();
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) return Math.max(1, Math.min(3600, Number(raw)));
  const parsedDate = Date.parse(raw);
  if (Number.isFinite(parsedDate)) {
    const diff = Math.ceil((parsedDate - Date.now()) / 1000);
    return Math.max(1, Math.min(3600, diff));
  }
  return 0;
}

function LoginForm() {
  const { t } = useLocale();
  const searchParams = useSearchParams();
  const nextPath = sanitizeNextPath(searchParams.get("next"));
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryAfterSec, setRetryAfterSec] = useState(0);
  const [sessionState, setSessionState] = useState<
    "checking" | "ready" | "misconfigured" | "forward-auth"
  >("checking");

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const data = await apiFetch<{
          enabled?: boolean;
          authenticated?: boolean;
          mode?: "none" | "password" | "forward-auth";
        }>("/api/auth/session");
        if (cancelled) return;
        if (!data?.enabled || data?.authenticated) {
          window.location.assign(nextPath);
          return;
        }
        if (data?.mode === "forward-auth") {
          setSessionState("forward-auth");
          setError(
            "Anmeldung erfolgt ausschließlich über Reverse-Proxy Forward-Auth (X-Pingufunk-Proxy-Secret + Remote-User)."
          );
          return;
        }
        setSessionState("ready");
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiClientError && err.status === 503) {
          setSessionState("misconfigured");
          setError(
            "Web-UI-Authentifizierung ist fehlkonfiguriert (PINGUFUNK_UI_PASSWORD / PINGUFUNK_FORWARD_AUTH_SECRET prüfen)."
          );
          return;
        }
        setSessionState("ready");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [nextPath]);

  useEffect(() => {
    if (retryAfterSec <= 0) return;
    const timer = setInterval(() => {
      setRetryAfterSec((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1_000);
    return () => clearInterval(timer);
  }, [retryAfterSec]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting || sessionState !== "ready" || retryAfterSec > 0) return;
    setError(null);
    setSubmitting(true);
    try {
      const data = await apiFetch<{ success?: boolean; error?: string }>("/api/auth/login", {
        method: "POST",
        body: { password },
      });
      if (!data?.success) {
        setError(data?.error ?? t("login.failed"));
        setSubmitting(false);
        return;
      }
      window.location.assign(nextPath);
    } catch (err) {
      if (err instanceof ApiClientError) {
        if (err.status === 429) {
          const seconds = parseRetryAfterSeconds(err.headers) || 30;
          setRetryAfterSec(seconds);
        }
        setError(err.message);
      } else {
        setError(t("login.networkError"));
      }
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-background p-6">
      <Card className="w-full max-w-md">
        <CardHeader className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <Brand />
            <LocaleToggle compact />
          </div>
          <CardTitle as="h2" className="flex items-center gap-2 text-xl">
            <Lock className="w-5 h-5 text-primary" />
            {t("login.title")}
          </CardTitle>
          <CardDescription>{t("login.description")}</CardDescription>
        </CardHeader>
        <CardContent>
          {sessionState === "checking" ? (
            <div className="flex flex-col items-center justify-center gap-3 py-8 text-center">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
              <output className="block text-sm text-muted-foreground">{t("login.checking")}</output>
            </div>
          ) : sessionState === "forward-auth" || sessionState === "misconfigured" ? (
            <div className="space-y-3">
              <div
                role="alert"
                className="rounded-lg border border-status-error-border bg-status-error-surface p-3 text-sm text-status-error"
              >
                {error}
              </div>
            </div>
          ) : (
            <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
              <div className="space-y-1.5">
                <label htmlFor="ui-login-password" className="text-sm font-medium block">
                  {t("login.passwordLabel")}
                </label>
                <div className="relative">
                  <Input
                    id="ui-login-password"
                    type={showPassword ? "text" : "password"}
                    autoComplete="current-password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    disabled={submitting}
                    aria-invalid={Boolean(error)}
                    placeholder={t("login.passwordPlaceholder")}
                    className="pr-10"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? t("login.hidePassword") : t("login.showPassword")}
                    aria-pressed={showPassword}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              {retryAfterSec > 0 && (
                <output className="block rounded-md border border-status-warning-border bg-status-warning-surface px-3 py-2 text-xs text-status-warning tabular-nums">
                  {t("login.rateLimited", { seconds: retryAfterSec })}
                </output>
              )}

              {error && (
                <p role="alert" className="text-sm text-status-error">
                  {error}
                </p>
              )}

              <Button
                type="submit"
                className="w-full"
                disabled={submitting || !password || retryAfterSec > 0}
              >
                {submitting ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <LogIn className="w-4 h-4" />
                )}
                {retryAfterSec > 0
                  ? t("login.waiting", { seconds: retryAfterSec })
                  : t("login.submit")}
              </Button>

              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                {t("login.cookieHint")}
              </p>
            </form>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen flex items-center justify-center bg-background p-6">
          <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
        </div>
      }
    >
      <LoginForm />
    </Suspense>
  );
}
