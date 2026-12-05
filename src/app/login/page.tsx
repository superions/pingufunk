"use client";

import { FormEvent, Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Lock, Loader2, LogIn } from "lucide-react";
import { Brand } from "@/components/brand";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";

function safeNextTarget(raw: string | null): string {
  if (!raw) return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return "/";
  }
  if (trimmed === "/login" || trimmed.startsWith("/login?") || trimmed.startsWith("/api/")) {
    return "/";
  }
  return trimmed;
}

function LoginForm() {
  const searchParams = useSearchParams();
  const nextPath = safeNextTarget(searchParams.get("next"));
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sessionState, setSessionState] = useState<"checking" | "ready" | "misconfigured">(
    "checking"
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/auth/session", { cache: "no-store" });
        if (cancelled) return;
        if (res.status === 503) {
          setSessionState("misconfigured");
          setError(
            "Web-UI-Authentifizierung ist fehlkonfiguriert (PINGUFUNK_UI_PASSWORD / PINGUFUNK_UI_PASSWORD_FILE prüfen)."
          );
          return;
        }
        if (res.ok) {
          const data = (await res.json()) as { enabled?: boolean; authenticated?: boolean };
          if (!data.enabled || data.authenticated) {
            window.location.assign(nextPath);
            return;
          }
        }
        setSessionState("ready");
      } catch {
        if (!cancelled) setSessionState("ready");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [nextPath]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting || sessionState === "misconfigured") return;
    setError(null);
    setSubmitting(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        error?: string;
      } | null;
      if (!res.ok || !data?.success) {
        setError(data?.error ?? "Anmeldung fehlgeschlagen");
        setSubmitting(false);
        return;
      }
      window.location.assign(nextPath);
    } catch {
      setError("Netzwerkfehler bei der Anmeldung");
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
                disabled={submitting || sessionState === "misconfigured"}
                placeholder="Web-UI Passwort eingeben"
                required
              />
            </div>

            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}

            <Button
              type="submit"
              className="w-full"
              disabled={submitting || sessionState === "misconfigured" || !password}
            >
              {submitting ? (
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              ) : (
                <LogIn className="w-4 h-4 mr-2" />
              )}
              Anmelden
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
