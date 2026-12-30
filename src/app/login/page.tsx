"use client";

import { FormEvent, Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Lock, Loader2, LogIn } from "lucide-react";
import { Brand } from "@/components/brand";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { ApiClientError, apiFetch } from "@/lib/api-client";
import { sanitizeNextPath } from "@/lib/ui-redirect";

function LoginForm() {
  const searchParams = useSearchParams();
  const nextPath = sanitizeNextPath(searchParams.get("next"));
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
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

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting || sessionState !== "ready") return;
    setError(null);
    setSubmitting(true);
    try {
      const data = await apiFetch<{ success?: boolean; error?: string }>("/api/auth/login", {
        method: "POST",
        body: { password },
      });
      if (!data?.success) {
        setError(data?.error ?? "Anmeldung fehlgeschlagen");
        setSubmitting(false);
        return;
      }
      window.location.assign(nextPath);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : "Netzwerkfehler bei der Anmeldung");
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-background p-6">
      <Card className="w-full max-w-md">
        <CardHeader className="space-y-3">
          <Brand />
          <CardTitle className="flex items-center gap-2 text-xl">
            <Lock className="w-5 h-5 text-primary" />
            Web-UI Anmeldung
          </CardTitle>
          <CardDescription>
            Melde dich mit dem serverseitig konfigurierten Pingufunk-Passwort an.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="ui-login-password" className="text-sm font-medium block">
                Passwort
              </label>
              <Input
                id="ui-login-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                disabled={submitting || sessionState !== "ready"}
                placeholder="Web-UI Passwort eingeben"
                required
              />
            </div>

            {sessionState === "checking" && (
              <output className="block text-xs text-muted-foreground">
                Sitzungsstatus wird geprüft…
              </output>
            )}

            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}

            <Button
              type="submit"
              className="w-full"
              disabled={submitting || sessionState !== "ready" || !password}
            >
              {submitting || sessionState === "checking" ? (
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              ) : (
                <LogIn className="w-4 h-4 mr-2" />
              )}
              {sessionState === "checking" ? "Prüfe Sitzung…" : "Anmelden"}
            </Button>
          </form>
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
