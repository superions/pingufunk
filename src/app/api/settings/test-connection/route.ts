import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { checkCsrfOrigin } from "@/lib/csrf-guard";
import {
  CredentialConfigurationError,
  credentialOverride,
  externalCredential,
} from "@/lib/credential-settings";
import { getSetting } from "@/lib/settings";
import { arrApiUrl, ArrRequestError } from "@/lib/read-only-arr-client";
import { redactText } from "@/lib/logger";

export const dynamic = "force-dynamic";

const TEST_TIMEOUT_MS = 5_000;

const requestSchema = z.object({
  target: z.enum(["sonarr", "radarr", "tvdb", "tmdb", "srgssr"]),
});

type TestTarget = z.infer<typeof requestSchema>["target"];

interface TestResult {
  ok: boolean;
  target: TestTarget;
  latencyMs: number;
  detail: string;
}

function safeDetail(text: string): string {
  return redactText(text).slice(0, 180);
}

async function testArrTarget(
  target: "sonarr" | "radarr",
  urlSettingKey: "integration.sonarr.url" | "integration.radarr.url",
  credentialEnv: "PINGUFUNK_SONARR_API_KEY" | "PINGUFUNK_RADARR_API_KEY",
  signal: AbortSignal
): Promise<{ ok: boolean; detail: string }> {
  const baseUrl = (await getSetting(urlSettingKey))?.trim() ?? "";
  if (!baseUrl) {
    return {
      ok: false,
      detail: `Keine ${target === "sonarr" ? "Sonarr" : "Radarr"}-URL gespeichert.`,
    };
  }
  const cred = await externalCredential(credentialEnv);
  if (!cred.configured || !cred.value) {
    return { ok: false, detail: `API-Key nicht konfiguriert (${credentialEnv} / _FILE).` };
  }
  const url = arrApiUrl(baseUrl, "api/v3/system/status");
  const response = await fetch(url, {
    method: "GET",
    headers: { "X-Api-Key": cred.value },
    redirect: "error",
    signal,
  });
  if (response.status === 401 || response.status === 403) {
    return { ok: false, detail: `Authentifizierung fehlgeschlagen (HTTP ${response.status}).` };
  }
  if (!response.ok) {
    return { ok: false, detail: `Dienst antwortete mit HTTP ${response.status}.` };
  }
  const payload = (await response.json().catch(() => null)) as { version?: unknown } | null;
  const version = typeof payload?.version === "string" ? payload.version.trim() : "";
  return {
    ok: true,
    detail: version ? `Erreichbar (Version ${version}).` : "Erreichbar (API v3 OK).",
  };
}

async function testTvdb(signal: AbortSignal): Promise<{ ok: boolean; detail: string }> {
  const key = await credentialOverride("api.tvdb.key");
  const pin = await credentialOverride("api.tvdb.pin");
  if (!key.configured || !key.value) {
    return { ok: false, detail: "TVDB API-Key nicht serverseitig konfiguriert." };
  }
  const body: Record<string, string> = { apikey: key.value };
  if (pin.configured && pin.value) body.pin = pin.value;

  const response = await fetch("https://api4.thetvdb.com/v4/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal,
  });
  if (response.status === 401 || response.status === 403) {
    return { ok: false, detail: `TVDB-Anmeldung abgelehnt (HTTP ${response.status}).` };
  }
  if (!response.ok) {
    return { ok: false, detail: `TVDB antwortete mit HTTP ${response.status}.` };
  }
  return { ok: true, detail: "TVDB v4 Login erfolgreich." };
}

async function testTmdb(signal: AbortSignal): Promise<{ ok: boolean; detail: string }> {
  const token = await credentialOverride("api.tmdb.key");
  if (!token.configured || !token.value) {
    return { ok: false, detail: "TMDB Read Access Token nicht serverseitig konfiguriert." };
  }
  const response = await fetch("https://api.themoviedb.org/3/configuration", {
    method: "GET",
    headers: { Authorization: `Bearer ${token.value}`, Accept: "application/json" },
    redirect: "error",
    signal,
  });
  if (response.status === 401 || response.status === 403) {
    return { ok: false, detail: `TMDB-Token abgelehnt (HTTP ${response.status}).` };
  }
  if (!response.ok) {
    return { ok: false, detail: `TMDB antwortete mit HTTP ${response.status}.` };
  }
  return { ok: true, detail: "TMDB v3 API erreichbar und authentifiziert." };
}

async function testSrgSsr(signal: AbortSignal): Promise<{ ok: boolean; detail: string }> {
  const key = await credentialOverride("api.srgssr.consumerKey");
  const secret = await credentialOverride("api.srgssr.consumerSecret");
  if (!key.configured || !key.value || !secret.configured || !secret.value) {
    return { ok: false, detail: "SRG-SSR Consumer Key/Secret nicht vollständig konfiguriert." };
  }
  const basic = Buffer.from(`${key.value}:${secret.value}`).toString("base64");
  const response = await fetch(
    "https://api.srgssr.ch/oauth/v1/accesstoken?grant_type=client_credentials",
    {
      method: "POST",
      headers: { Authorization: `Basic ${basic}` },
      redirect: "error",
      signal,
    }
  );
  if (response.status === 401 || response.status === 403) {
    return { ok: false, detail: `SRG-SSR OAuth abgelehnt (HTTP ${response.status}).` };
  }
  if (!response.ok) {
    return { ok: false, detail: `SRG-SSR antwortete mit HTTP ${response.status}.` };
  }
  return { ok: true, detail: "SRG-SSR OAuth Token erfolgreich bezogen." };
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const csrfBlocked = checkCsrfOrigin(request);
  if (csrfBlocked) return csrfBlocked;

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: "Ungültiger JSON-Body" }, { status: 400 });
  }

  const parsed = requestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json({ error: "Unbekanntes Test-Ziel" }, { status: 400 });
  }

  const target = parsed.data.target;
  const startedAt = Date.now();
  const signal = AbortSignal.timeout(TEST_TIMEOUT_MS);

  try {
    let outcome: { ok: boolean; detail: string };
    switch (target) {
      case "sonarr":
        outcome = await testArrTarget(
          "sonarr",
          "integration.sonarr.url",
          "PINGUFUNK_SONARR_API_KEY",
          signal
        );
        break;
      case "radarr":
        outcome = await testArrTarget(
          "radarr",
          "integration.radarr.url",
          "PINGUFUNK_RADARR_API_KEY",
          signal
        );
        break;
      case "tvdb":
        outcome = await testTvdb(signal);
        break;
      case "tmdb":
        outcome = await testTmdb(signal);
        break;
      case "srgssr":
        outcome = await testSrgSsr(signal);
        break;
    }

    const result: TestResult = {
      ok: outcome.ok,
      target,
      latencyMs: Math.max(0, Date.now() - startedAt),
      detail: safeDetail(outcome.detail),
    };
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    let detail = "Verbindung fehlgeschlagen oder Zeitüberschreitung (5 s).";
    if (error instanceof CredentialConfigurationError) {
      detail = "Zugangsdaten sind fehlerhaft oder widersprüchlich konfiguriert.";
    } else if (error instanceof ArrRequestError) {
      detail = "Ungültige Basis-URL (nur HTTP/HTTPS ohne Zugangsdaten erlaubt).";
    }
    const result: TestResult = {
      ok: false,
      target,
      latencyMs: Math.max(0, Date.now() - startedAt),
      detail: safeDetail(detail),
    };
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  }
}
