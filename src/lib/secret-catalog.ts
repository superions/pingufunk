/**
 * Declarative, strictly Node-free catalog of server-side secrets displayed in
 * `SecretsOverviewCard` and `ConfigBackupCard` (single source of truth).
 */

export type SecretStatus = "present" | "missing" | "invalid" | "unknown";

export type SecretGroup = "security" | "metadata" | "arr" | "notifications" | "streaming";

interface ServerSecretDescriptor {
  readonly id: string;
  readonly label: string;
  readonly envVarDisplay: string;
  readonly envKeys: readonly string[];
  readonly group: SecretGroup;
  readonly settingsFallbackKeys?: readonly string[];
  readonly arrKey?: "sonarr" | "radarr";
  readonly topLevelKey?: "pingufunkApiKey" | "uiAuth" | "forwardAuth" | "webhook";
  readonly includeInBackupChecklist: boolean;
}

export const SECRET_GROUP_LABELS: Readonly<Record<SecretGroup, string>> = {
  security: "Zugriffsschutz & Token-Signatur",
  metadata: "Metadaten-APIs",
  arr: "Sonarr & Radarr",
  notifications: "Benachrichtigungen",
  streaming: "Proxys & YouTube",
};

const SERVER_SECRET_CATALOG: readonly ServerSecretDescriptor[] = [
  {
    id: "pingufunk-api-key",
    label: "Pingufunk API-Key",
    envVarDisplay: "PINGUFUNK_API_KEY_FILE",
    envKeys: ["PINGUFUNK_API_KEY"],
    group: "security",
    topLevelKey: "pingufunkApiKey",
    includeInBackupChecklist: true,
  },
  {
    id: "token-secret",
    label: "Release-Token-Secret (HMAC)",
    envVarDisplay: "PINGUFUNK_TOKEN_SECRET_FILE",
    envKeys: ["PINGUFUNK_TOKEN_SECRET"],
    group: "security",
    includeInBackupChecklist: false,
  },
  {
    id: "ui-password",
    label: "Web-UI-Passwort",
    envVarDisplay: "PINGUFUNK_UI_PASSWORD_FILE",
    envKeys: ["PINGUFUNK_UI_PASSWORD"],
    group: "security",
    topLevelKey: "uiAuth",
    includeInBackupChecklist: true,
  },
  {
    id: "forward-auth-secret",
    label: "Forward-Auth-Proxy-Secret",
    envVarDisplay: "PINGUFUNK_FORWARD_AUTH_SECRET_FILE",
    envKeys: ["PINGUFUNK_FORWARD_AUTH_SECRET"],
    group: "security",
    topLevelKey: "forwardAuth",
    includeInBackupChecklist: true,
  },
  {
    id: "tvdb-key",
    label: "TVDB API-Key",
    envVarDisplay: "PINGUFUNK_TVDB_KEY_FILE",
    envKeys: ["PINGUFUNK_TVDB_KEY"],
    group: "metadata",
    settingsFallbackKeys: ["api.tvdb.key"],
    includeInBackupChecklist: true,
  },
  {
    id: "tvdb-pin",
    label: "TVDB Subscriber-PIN (optional)",
    envVarDisplay: "PINGUFUNK_TVDB_PIN_FILE",
    envKeys: ["PINGUFUNK_TVDB_PIN"],
    group: "metadata",
    settingsFallbackKeys: ["api.tvdb.pin"],
    includeInBackupChecklist: false,
  },
  {
    id: "tmdb-token",
    label: "TMDB Read Access Token",
    envVarDisplay: "PINGUFUNK_TMDB_READ_TOKEN_FILE",
    envKeys: ["PINGUFUNK_TMDB_READ_TOKEN"],
    group: "metadata",
    settingsFallbackKeys: ["api.tmdb.key"],
    includeInBackupChecklist: true,
  },
  {
    id: "srgssr-oauth",
    label: "SRG-SSR OAuth (SRF)",
    envVarDisplay: "PINGUFUNK_SRGSSR_CONSUMER_KEY_FILE / _SECRET_FILE",
    envKeys: ["PINGUFUNK_SRGSSR_CONSUMER_KEY", "PINGUFUNK_SRGSSR_CONSUMER_SECRET"],
    group: "metadata",
    settingsFallbackKeys: ["api.srgssr.consumerKey", "api.srgssr.consumerSecret"],
    includeInBackupChecklist: true,
  },
  {
    id: "sonarr-key",
    label: "Sonarr API-Key",
    envVarDisplay: "PINGUFUNK_SONARR_API_KEY_FILE",
    envKeys: ["PINGUFUNK_SONARR_API_KEY"],
    group: "arr",
    arrKey: "sonarr",
    includeInBackupChecklist: true,
  },
  {
    id: "radarr-key",
    label: "Radarr API-Key",
    envVarDisplay: "PINGUFUNK_RADARR_API_KEY_FILE",
    envKeys: ["PINGUFUNK_RADARR_API_KEY"],
    group: "arr",
    arrKey: "radarr",
    includeInBackupChecklist: true,
  },
  {
    id: "webhook-url",
    label: "Webhook-URL",
    envVarDisplay: "PINGUFUNK_WEBHOOK_URL_FILE",
    envKeys: ["PINGUFUNK_WEBHOOK_URL"],
    group: "notifications",
    topLevelKey: "webhook",
    includeInBackupChecklist: true,
  },
  {
    id: "webhook-token",
    label: "Webhook-Token (optional)",
    envVarDisplay: "PINGUFUNK_WEBHOOK_TOKEN_FILE",
    envKeys: ["PINGUFUNK_WEBHOOK_TOKEN"],
    group: "notifications",
    includeInBackupChecklist: false,
  },
  {
    id: "proxy-global",
    label: "Streaming-Proxy (Global)",
    envVarDisplay: "PINGUFUNK_STREAMING_PROXY_URL_FILE",
    envKeys: ["PINGUFUNK_STREAMING_PROXY_URL"],
    group: "streaming",
    settingsFallbackKeys: ["download.proxyUrl"],
    includeInBackupChecklist: true,
  },
  {
    id: "proxy-orf",
    label: "ORF-Sender-Proxy (AT)",
    envVarDisplay: "PINGUFUNK_PROXY_ORF_URL_FILE",
    envKeys: ["PINGUFUNK_PROXY_ORF_URL"],
    group: "streaming",
    includeInBackupChecklist: false,
  },
  {
    id: "proxy-srf",
    label: "SRF-Sender-Proxy (CH)",
    envVarDisplay: "PINGUFUNK_PROXY_SRF_URL_FILE",
    envKeys: ["PINGUFUNK_PROXY_SRF_URL"],
    group: "streaming",
    includeInBackupChecklist: false,
  },
  {
    id: "proxy-youtube",
    label: "YouTube-Sender-Proxy",
    envVarDisplay: "PINGUFUNK_PROXY_YOUTUBE_URL_FILE",
    envKeys: ["PINGUFUNK_PROXY_YOUTUBE_URL"],
    group: "streaming",
    includeInBackupChecklist: false,
  },
  {
    id: "youtube-cookies",
    label: "YouTube Cookies-Datei",
    envVarDisplay: "PINGUFUNK_YOUTUBE_COOKIES_FILE",
    envKeys: ["PINGUFUNK_YOUTUBE_COOKIES_FILE"],
    group: "streaming",
    includeInBackupChecklist: false,
  },
  {
    id: "youtube-po-token",
    label: "YouTube PO-Token",
    envVarDisplay: "PINGUFUNK_YOUTUBE_PO_TOKEN_FILE",
    envKeys: ["PINGUFUNK_YOUTUBE_PO_TOKEN"],
    group: "streaming",
    includeInBackupChecklist: false,
  },
];

export interface SecretStatusInputs {
  settings?: Record<string, string | undefined> | null;
  arrCredentials?: Partial<Record<"sonarr" | "radarr", SecretStatus>>;
  pingufunkApiKeyStatus?: SecretStatus;
  uiAuthStatus?: SecretStatus;
  forwardAuthStatus?: SecretStatus;
  webhookStatus?: SecretStatus;
  secretStatuses?: Partial<Record<string, SecretStatus>>;
}

export interface ResolvedSecretEntry extends ServerSecretDescriptor {
  status: SecretStatus;
}

/** Resolve authoritative server-secret status from the declarative status map with legacy header fallbacks. */
export function resolveServerSecrets(inputs: SecretStatusInputs): ResolvedSecretEntry[] {
  const {
    settings,
    arrCredentials,
    pingufunkApiKeyStatus,
    uiAuthStatus,
    forwardAuthStatus,
    webhookStatus,
    secretStatuses,
  } = inputs;

  return SERVER_SECRET_CATALOG.map((entry) => {
    const observed = entry.envKeys
      .map((key) => secretStatuses?.[key])
      .filter((s): s is SecretStatus => Boolean(s && s !== "unknown"));

    let status: SecretStatus = "unknown";
    if (observed.includes("invalid")) {
      status = "invalid";
    } else if (observed.length === entry.envKeys.length) {
      status = observed.every((s) => s === "present") ? "present" : "missing";
    } else if (entry.arrKey && arrCredentials?.[entry.arrKey]) {
      status = arrCredentials[entry.arrKey]!;
    } else if (entry.topLevelKey) {
      const top =
        entry.topLevelKey === "pingufunkApiKey"
          ? pingufunkApiKeyStatus
          : entry.topLevelKey === "uiAuth"
            ? uiAuthStatus
            : entry.topLevelKey === "forwardAuth"
              ? forwardAuthStatus
              : webhookStatus;
      if (top) status = top;
    } else if (settings && entry.settingsFallbackKeys?.length) {
      const allPresent = entry.settingsFallbackKeys.every((key) => Boolean(settings[key]));
      status = allPresent ? "present" : "missing";
    }

    return { ...entry, status };
  });
}

/** Deduplicated checklist of missing/invalid secrets for ConfigBackupCard dry-run/import notices. */
export function collectPendingBackupSecrets(
  inputs: SecretStatusInputs
): Array<{ label: string; envVar: string; state: "missing" | "invalid" }> {
  return resolveServerSecrets(inputs)
    .filter(
      (entry): entry is ResolvedSecretEntry & { status: "missing" | "invalid" } =>
        entry.includeInBackupChecklist && (entry.status === "missing" || entry.status === "invalid")
    )
    .map((entry) => ({
      label: entry.label,
      envVar: entry.envVarDisplay,
      state: entry.status,
    }));
}
