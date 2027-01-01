export const CREDENTIAL_ENV = {
  "api.pingufunk.key": "PINGUFUNK_API_KEY",
  "api.tvdb.key": "PINGUFUNK_TVDB_KEY",
  "api.tvdb.pin": "PINGUFUNK_TVDB_PIN",
  "api.tmdb.key": "PINGUFUNK_TMDB_READ_TOKEN",
  "api.sonarr.key": "PINGUFUNK_SONARR_API_KEY",
  "api.radarr.key": "PINGUFUNK_RADARR_API_KEY",
  "api.srgssr.consumerKey": "PINGUFUNK_SRGSSR_CONSUMER_KEY",
  "api.srgssr.consumerSecret": "PINGUFUNK_SRGSSR_CONSUMER_SECRET",
  "download.proxyUrl": "PINGUFUNK_STREAMING_PROXY_URL",
  "download.proxyUrl.orf": "PINGUFUNK_PROXY_ORF_URL",
  "download.proxyUrl.srf": "PINGUFUNK_PROXY_SRF_URL",
} as const;

export type CredentialSettingKey = keyof typeof CREDENTIAL_ENV;

const MASKED_CREDENTIAL = "••••••••";

export function isCredentialSettingKey(key: string): key is CredentialSettingKey {
  return Object.hasOwn(CREDENTIAL_ENV, key);
}

export function maskSetting(key: string, value: string): string {
  return isCredentialSettingKey(key) && value ? MASKED_CREDENTIAL : value;
}

export function isMaskedSetting(key: string, value: unknown): boolean {
  return isCredentialSettingKey(key) && value === MASKED_CREDENTIAL;
}
