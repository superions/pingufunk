import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { CredentialConfigurationError, externalCredential } from "@/lib/credential-settings";
import { isLinkLocalMetadataLiteral } from "@/lib/arr-base-url";
import { safeFetch } from "@/lib/http-transport";
import { BlockedTargetError } from "@/lib/ip-safety";
import { getCredentialSetting, getSetting } from "@/lib/settings";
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

async function cancelBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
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
  let parsedBase: URL | null = null;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    parsedBase = null;
  }
  if (parsedBase && isLinkLocalMetadataLiteral(parsedBase.hostname)) {
    return {
      ok: false,
      detail: "Link-Local-/Cloud-Metadata-Zieladresse ist aus Sicherheitsgründen blockiert.",
    };
  }
  const url = arrApiUrl(baseUrl, "api/v3/system/status");
  let response: Response;
  try {
    response = await safeFetch(
      url,
      {
        method: "GET",
        headers: { "X-Api-Key": cred.value },
        redirect: "error",
        signal,
      },
      { networkPolicy: "lan-no-metadata" }
    );
  } catch (error) {
    if (error instanceof BlockedTargetError) {
      return {
        ok: false,
        detail: "Link-Local-/Cloud-Metadata-Zieladresse ist aus Sicherheitsgründen blockiert.",
      };
    }
    throw error;
  }
  if (response.status === 401 || response.status === 403) {
    await cancelBody(response);
    return { ok: false, detail: `Authentifizierung fehlgeschlagen (HTTP ${response.status}).` };
  }
  if (!response.ok) {
    await cancelBody(response);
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
  const key = (await getCredentialSetting("api.tvdb.key"))?.trim() ?? "";
  const pin = (await getCredentialSetting("api.tvdb.pin"))?.trim() ?? "";
  if (!key) {
    return { ok: false, detail: "TVDB API-Key nicht serverseitig konfiguriert." };
  }
  const body: Record<string, string> = { apikey: key };
  if (pin) body.pin = pin;

  const response = await safeFetch(
    "https://api4.thetvdb.com/v4/login",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    },
    { networkPolicy: "public" }
  );
  await cancelBody(response);
  if (response.status === 401 || response.status === 403) {
    return { ok: false, detail: `TVDB-Anmeldung abgelehnt (HTTP ${response.status}).` };
  }
  if (!response.ok) {
    return { ok: false, detail: `TVDB antwortete mit HTTP ${response.status}.` };
  }
  return { ok: true, detail: "TVDB v4 Login erfolgreich." };
}

async function testTmdb(signal: AbortSignal): Promise<{ ok: boolean; detail: string }> {
  const token = (await getCredentialSetting("api.tmdb.key"))?.trim() ?? "";
  if (!token) {
    return { ok: false, detail: "TMDB Read Access Token nicht serverseitig konfiguriert." };
  }
  if (!token.startsWith("eyJ")) {
    return {
      ok: false,
      detail: "TMDB erfordert ein v4 Read Access Token (Bearer-JWT), keinen v3-Query-Key.",
    };
  }
  const response = await safeFetch(
    "https://api.themoviedb.org/3/configuration",
    {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      redirect: "error",
      signal,
    },
    { networkPolicy: "public" }
  );
  await cancelBody(response);
  if (response.status === 401 || response.status === 403) {
    return { ok: false, detail: `TMDB-Token abgelehnt (HTTP ${response.status}).` };
  }
  if (!response.ok) {
    return { ok: false, detail: `TMDB antwortete mit HTTP ${response.status}.` };
  }
  return { ok: true, detail: "TMDB v3 API erreichbar und authentifiziert." };
}

async function testSrgSsr(signal: AbortSignal): Promise<{ ok: boolean; detail: string }> {
  const key = (await getCredentialSetting("api.srgssr.consumerKey"))?.trim() ?? "";
  const secret = (await getCredentialSetting("api.srgssr.consumerSecret"))?.trim() ?? "";
  if (!key || !secret) {
    return { ok: false, detail: "SRG-SSR Consumer Key/Secret nicht vollständig konfiguriert." };
  }
  const basic = Buffer.from(`${key}:${secret}`).toString("base64");
  const response = await safeFetch(
    "https://api.srgssr.ch/oauth/v1/accesstoken?grant_type=client_credentials",
    {
      method: "POST",
      headers: { Authorization: `Basic ${basic}` },
      redirect: "error",
      signal,
    },
    { networkPolicy: "public" }
  );
  await cancelBody(response);
  if (response.status === 401 || response.status === 403) {
    return { ok: false, detail: `SRG-SSR OAuth abgelehnt (HTTP ${response.status}).` };
  }
  if (!response.ok) {
    return { ok: false, detail: `SRG-SSR antwortete mit HTTP ${response.status}.` };
  }
  return { ok: true, detail: "SRG-SSR OAuth Token erfolgreich bezogen." };
}

export const POST = withApiHandler(
  {
    scope: "Settings",
    csrf: true,
    bodySchema: requestSchema,
    invalidBodyMessage: "Ungültiger JSON-Body",
  },
  async ({ body }) => {
    const target = body.target;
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
      return NextResponse.json(result);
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
      return NextResponse.json(result);
    }
  }
);
