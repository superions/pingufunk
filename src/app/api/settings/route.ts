import { NextResponse } from "next/server";
import { syncLocalCatalogue } from "@/catalogue/sync";
import { withApiHandler } from "@/lib/api-handler";
import { prisma, writeTransaction } from "@/lib/db";
import { isPrismaErrorCode } from "@/lib/errors";
import { describeError, logger } from "@/lib/logger";
import { recordActivity } from "@/lib/activity-log";
import { getForwardAuthStatus, getUiAuthStatus, type UiAuthStatus } from "@/lib/ui-auth";
import { getReleaseTokenSecretStatus } from "@/lib/release-signing-key";
import { getWebhookStatus } from "@/lib/notifications";
import { getYoutubeCookiesFileStatus, getYoutubePoTokenStatus } from "@/lib/youtube-auth";
import { CredentialConfigurationError, externalCredential } from "@/lib/credential-settings";
import {
  getPerSenderProxyStatuses,
  parseValidatedProxyUrl,
  PROXY_SCOPE_ENV,
  ProxyConfigurationError,
} from "@/lib/http-transport";
import { assertNotLinkLocalMetadataTarget } from "@/lib/ip-safety";
import {
  DEFAULT_PRODUCT_SETTINGS,
  normalizeSetting,
  invalidSettingKeys,
  isWritableSettingKey,
  resolveSettingInvalidations,
} from "@/lib/settings-schema";
import { clearSettingsCache, getCredentialSetting } from "@/lib/settings";
import { clearMetadataCaches, clearSearchSnapshots, clearTTLCache } from "@/lib/cache";
import {
  CREDENTIAL_ENV,
  isCredentialSettingKey,
  isMaskedSetting,
  maskSetting,
  type CredentialSettingKey,
} from "@/lib/settings-redaction";

// Default settings
const DEFAULT_SETTINGS: Record<string, string> = {
  ...DEFAULT_PRODUCT_SETTINGS,
  ...Object.fromEntries(Object.keys(CREDENTIAL_ENV).map((key) => [key, ""])),
};

function isHiddenSettingKey(key: string): boolean {
  return key.startsWith("internal.") || key === "tvdb_token" || key === "tvdb_token_expiry";
}

function visibleSetting(key: string, value: string): string {
  // Legacy malformed integration URLs may contain credentials. Keep the row
  // untouched, expose only its invalid-key status, never the unsafe URL.
  if (key === "integration.sonarr.url" || key === "integration.radarr.url") {
    return normalizeSetting(key, value) ?? "";
  }
  // A legacy TMDB v3 key is preserved in storage but cannot be used without
  // putting it in a query URL. Do not describe it as an active credential.
  if (key === "api.tmdb.key" && !value.startsWith("eyJ")) return "";
  return maskSetting(key, value);
}

/** Invalidate only the caches and snapshots declared by the changed setting definitions. */
function invalidateSettingConsumers(keys: readonly string[]): void {
  clearSettingsCache();
  if (keys.length === 0) return;

  const plan = resolveSettingInvalidations(keys);
  if (plan.metadataCache) clearMetadataCaches();
  if (plan.searchSnapshots) clearSearchSnapshots();
  if (plan.ttlCache) clearTTLCache();
}

function settingsHeaders(settings: Record<string, string>): Record<string, string> {
  return {
    "Cache-Control": "no-store",
    "X-Pingufunk-Invalid-Settings": invalidSettingKeys(settings).join(","),
  };
}

async function credentialPresence(
  key: CredentialSettingKey
): Promise<{ value: string; status: UiAuthStatus }> {
  try {
    const value = (await getCredentialSetting(key)) ?? "";
    if (!value) {
      return { value: "", status: "missing" };
    }
    // A legacy non-JWT TMDB v3 API key cannot be used for Bearer auth; report it explicitly as invalid.
    if (key === "api.tmdb.key" && !value.startsWith("eyJ")) {
      return { value: "", status: "invalid" };
    }
    if (key === "download.proxyUrl") {
      parseValidatedProxyUrl(value);
    }
    return { value: visibleSetting(key, value), status: "present" };
  } catch (error) {
    if (error instanceof CredentialConfigurationError || error instanceof ProxyConfigurationError) {
      return { value: "", status: "invalid" };
    }
    throw error;
  }
}

// GET /api/settings - Fetch all settings or specific key
export const GET = withApiHandler(
  { scope: "Settings", errorMessage: "Einstellungen konnten nicht geladen werden." },
  async ({ request }) => {
    const { searchParams } = new URL(request.url);
    const key = searchParams.get("key");

    if (key) {
      if (isHiddenSettingKey(key)) {
        return NextResponse.json({ error: "Einstellung ist nicht verfügbar." }, { status: 404 });
      }
      // Fetch single setting
      const config = await prisma.config.findUnique({
        where: { key },
      });
      let value: string | null = config?.value ?? DEFAULT_SETTINGS[key] ?? null;
      const credential = isCredentialSettingKey(key) ? await credentialPresence(key) : null;
      if (credential) value = credential.value;
      return NextResponse.json(
        {
          key,
          value:
            value === null
              ? null
              : credential
                ? credential.value
                : visibleSetting(key, normalizeSetting(key, value) ?? value),
          ...(credential ? { status: credential.status } : {}),
        },
        {
          headers: {
            ...settingsHeaders(value === null ? {} : { [key]: value }),
            ...(credential
              ? {
                  "X-Pingufunk-Secret-Statuses": `${CREDENTIAL_ENV[key as CredentialSettingKey]}=${credential.status}`,
                }
              : {}),
            ...(credential && ["api.sonarr.key", "api.radarr.key"].includes(key)
              ? { "X-Pingufunk-Arr-Credentials": `${key.split(".")[1]}=${credential.status}` }
              : {}),
            ...(credential && key === "api.pingufunk.key"
              ? { "X-Pingufunk-Api-Key-Status": credential.status }
              : {}),
          },
        }
      );
    }

    // Fetch all settings
    // Internal paged catalogues never belong to the general settings read.
    const configs = await prisma.config.findMany({
      where: {
        NOT: {
          OR: [
            { key: { startsWith: "internal." } },
            { key: { in: ["tvdb_token", "tvdb_token_expiry"] } },
          ],
        },
      },
    });
    const settings: Record<string, string> = { ...DEFAULT_SETTINGS };

    for (const config of configs) {
      if (isHiddenSettingKey(config.key)) continue;
      settings[config.key] = config.value;
    }
    const arrCredentials: string[] = [];
    const secretStatuses: string[] = [];
    let pingufunkApiKeyStatus: UiAuthStatus = "missing";
    for (const key of Object.keys(CREDENTIAL_ENV) as CredentialSettingKey[]) {
      const credential = await credentialPresence(key);
      settings[key] = credential.value;
      secretStatuses.push(`${CREDENTIAL_ENV[key]}=${credential.status}`);
      if (["api.sonarr.key", "api.radarr.key"].includes(key))
        arrCredentials.push(`${key.split(".")[1]}=${credential.status}`);
      if (key === "api.pingufunk.key") pingufunkApiKeyStatus = credential.status;
    }
    const [
      uiAuthStatus,
      forwardAuthStatus,
      tokenSecretStatus,
      webhookStatus,
      webhookTokenStatus,
      perSenderProxies,
      youtubeCookiesStatus,
      youtubePoTokenStatus,
    ] = await Promise.all([
      getUiAuthStatus(),
      getForwardAuthStatus(),
      getReleaseTokenSecretStatus(),
      getWebhookStatus(),
      externalCredential("PINGUFUNK_WEBHOOK_TOKEN")
        .then((cred): UiAuthStatus => (cred.configured ? "present" : "missing"))
        .catch((err): UiAuthStatus => {
          if (err instanceof CredentialConfigurationError) return "invalid";
          throw err;
        }),
      getPerSenderProxyStatuses(),
      getYoutubeCookiesFileStatus(),
      getYoutubePoTokenStatus(),
    ]);
    secretStatuses.push(
      `PINGUFUNK_UI_PASSWORD=${uiAuthStatus}`,
      `PINGUFUNK_FORWARD_AUTH_SECRET=${forwardAuthStatus}`,
      `PINGUFUNK_TOKEN_SECRET=${tokenSecretStatus}`,
      `PINGUFUNK_WEBHOOK_URL=${webhookStatus}`,
      `PINGUFUNK_WEBHOOK_TOKEN=${webhookTokenStatus}`,
      `${PROXY_SCOPE_ENV.orf}=${perSenderProxies.orf}`,
      `${PROXY_SCOPE_ENV.srf}=${perSenderProxies.srf}`,
      `${PROXY_SCOPE_ENV.youtube}=${perSenderProxies.youtube}`,
      `PINGUFUNK_YOUTUBE_COOKIES_FILE=${youtubeCookiesStatus}`,
      `PINGUFUNK_YOUTUBE_PO_TOKEN=${youtubePoTokenStatus}`
    );
    return NextResponse.json(
      Object.fromEntries(
        Object.entries(settings).map(([key, value]) => [
          key,
          isCredentialSettingKey(key)
            ? value
            : visibleSetting(key, normalizeSetting(key, value) ?? value),
        ])
      ),
      {
        headers: {
          ...settingsHeaders(settings),
          "X-Pingufunk-Arr-Credentials": arrCredentials.join(","),
          "X-Pingufunk-Api-Key-Status": pingufunkApiKeyStatus,
          "X-Pingufunk-Ui-Auth-Status": uiAuthStatus,
          "X-Pingufunk-Webhook-Status": webhookStatus,
          "X-Pingufunk-Secret-Statuses": secretStatuses.join(","),
        },
      }
    );
  }
);

// POST /api/settings - Update settings
export const POST = withApiHandler(
  {
    scope: "Settings",
    csrf: true,
    requireWrites: true,
  },
  async ({ request }) => {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Ungültiger Anfragekörper." }, { status: 400 });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Ungültiger Anfragekörper." }, { status: 400 });
    }
    const input = body as Record<string, unknown>;
    const single = Object.hasOwn(input, "key");
    if (
      single &&
      (typeof input.key !== "string" ||
        !input.key ||
        !Object.hasOwn(input, "value") ||
        Object.keys(input).some((key) => !["key", "value"].includes(key)))
    ) {
      return NextResponse.json({ error: "Ungültiger Anfragekörper." }, { status: 400 });
    }
    const submitted = single
      ? [[input.key as string, input.value] as const]
      : Object.entries(input);
    const entries: [string, string][] = [];
    for (const [key, value] of submitted) {
      if (key === "provider.youtube.enabled") {
        // Preserve legacy bulk readback as a no-op; this route cannot change the
        // generation-bound switch independently of its registry.
        const stored = await prisma.config.findUnique({ where: { key }, select: { value: true } });
        if (!single && value === (stored?.value ?? "false")) continue;
        return NextResponse.json(
          {
            error:
              "YouTube-Registry und Aktivierung bitte gemeinsam über den YouTube-Katalog speichern.",
          },
          { status: 400 }
        );
      }
      if (isHiddenSettingKey(key)) {
        return NextResponse.json({ error: "Einstellung ist nicht verfügbar." }, { status: 404 });
      }
      // Legacy masked bulk readback is a no-op, never a credential update.
      if (isMaskedSetting(key, value) || (!single && isCredentialSettingKey(key) && value === ""))
        continue;
      if (isCredentialSettingKey(key)) {
        return NextResponse.json(
          { error: "Zugangsdaten bitte ausschließlich serverseitig konfigurieren." },
          { status: 400 }
        );
      }
      const normalized = normalizeSetting(key, value);
      if (normalized === undefined || normalized === null) {
        return NextResponse.json(
          { error: "Ungültige oder unbekannte Einstellung." },
          { status: 400 }
        );
      }
      if (
        (key === "integration.sonarr.url" || key === "integration.radarr.url") &&
        normalized !== ""
      ) {
        try {
          await assertNotLinkLocalMetadataTarget(normalized);
        } catch {
          return NextResponse.json(
            {
              error:
                "Link-Local-/Cloud-Metadata-Zieladresse ist aus Sicherheitsgründen nicht erlaubt.",
            },
            { status: 400 }
          );
        }
      }
      entries.push([key, normalized]);
    }
    const changedKeys = entries.map(([key]) => key);
    try {
      // Sequential statements in one transaction: a later failure cannot leave a
      // partially persisted policy. Return the actual rows, not submitted inputs.
      const confirmed = entries.length
        ? await writeTransaction(async (tx) => {
            const rows: [string, string][] = [];
            for (const [key, value] of entries) {
              const row = await tx.config.upsert({
                where: { key },
                update: { value },
                create: { key, value },
                select: { key: true, value: true },
              });
              if (row.key !== key || normalizeSetting(row.key, row.value) !== row.value)
                throw new Error("Invalid persisted setting");
              rows.push([row.key, row.value]);
            }
            return Object.fromEntries(rows);
          })
        : {};
      if (changedKeys.length) {
        invalidateSettingConsumers(changedKeys);
        if (changedKeys.includes("catalogue.minDurationSeconds")) {
          void syncLocalCatalogue({ mode: "full", forceFull: true }).catch((syncError) => {
            logger.warn(
              "Settings",
              "Background catalogue resync after minDurationSeconds update failed",
              describeError(syncError)
            );
          });
        }
        for (const arrKey of ["integration.sonarr.url", "integration.radarr.url"] as const) {
          if (changedKeys.includes(arrKey)) {
            logger.info("Settings", "Updated Arr integration base URL", { key: arrKey });
            recordActivity({
              category: "sync",
              type: "settings.arr_url_updated",
              target: arrKey,
              outcome: "ok",
            });
          }
        }
      }
      return NextResponse.json(
        {
          success: true,
          updated: changedKeys.length,
          ...(single ? { key: input.key } : {}),
          settings: confirmed,
        },
        { headers: { "Cache-Control": "no-store" } }
      );
    } catch (error) {
      // A lost commit acknowledgement is not a proven rollback. Invalidate even
      // on uncertainty and require readback; never silently retry a settings write.
      invalidateSettingConsumers(changedKeys);
      logger.error("Settings", "Settings commit unconfirmed", describeError(error));
      return NextResponse.json(
        {
          error:
            "Speichern der Einstellungen unbestätigt; bitte vor einem erneuten Versuch neu laden.",
          committed: "unknown",
        },
        { status: 500 }
      );
    }
  }
);

// DELETE /api/settings - Delete a setting (reset to default)
export const DELETE = withApiHandler(
  {
    scope: "Settings",
    csrf: true,
    requireWrites: true,
    errorMessage: "Einstellung konnte nicht zurückgesetzt werden.",
  },
  async ({ request }) => {
    const { searchParams } = new URL(request.url);
    const key = searchParams.get("key");

    if (!key) {
      return NextResponse.json({ error: "Parameter 'key' erforderlich." }, { status: 400 });
    }
    if (
      isCredentialSettingKey(key) ||
      isHiddenSettingKey(key) ||
      key === "provider.youtube.enabled"
    ) {
      return NextResponse.json(
        {
          error:
            key === "provider.youtube.enabled"
              ? "YouTube-Registry und Aktivierung bitte gemeinsam über den YouTube-Katalog speichern."
              : "Zugangsdaten bitte ausschließlich serverseitig konfigurieren.",
        },
        { status: 400 }
      );
    }

    if (!isWritableSettingKey(key)) {
      return NextResponse.json(
        { error: "Unbekannte Einstellung ist schreibgeschützt." },
        { status: 400 }
      );
    }
    const triggerMinDurationResync = () => {
      if (key !== "catalogue.minDurationSeconds") return;
      void syncLocalCatalogue({ mode: "full", forceFull: true }).catch((syncError) => {
        logger.warn(
          "Settings",
          "Background catalogue resync after minDurationSeconds reset failed",
          describeError(syncError)
        );
      });
    };
    try {
      await prisma.config.delete({
        where: { key },
      });
      invalidateSettingConsumers([key]);
      triggerMinDurationResync();
      return NextResponse.json({ success: true, key });
    } catch (error) {
      // Only an absent key is an idempotent success; DB failure is not a reset.
      if (isPrismaErrorCode(error, "P2025")) {
        invalidateSettingConsumers([key]);
        triggerMinDurationResync();
        return NextResponse.json({ success: true, key });
      }
      throw error;
    }
  }
);
