import type { WritableSettingKey } from "@/lib/settings-schema";

export type SettingsTab = "general" | "api" | "matching" | "youtube" | "cache" | "system";

export const VALID_SETTINGS_TABS = new Set<SettingsTab>([
  "general",
  "api",
  "matching",
  "youtube",
  "cache",
  "system",
]);

interface QuickJumpItem {
  tab: SettingsTab;
  label: string;
  keywords: string;
}

const SETTINGS_INDEX: readonly QuickJumpItem[] = [
  {
    tab: "general",
    label: "Darstellung & Sprache / Appearance & Language",
    keywords:
      "darstellung farbschema theme dark light system sprache language deutsch english i18n",
  },
  {
    tab: "general",
    label: "Allgemein & Downloads",
    keywords:
      "pfad path qualität quality mkv untertitel subtitles originalton surround cover nfo parallel kategorien retry resume",
  },
  {
    tab: "general",
    label: "History-Aufbewahrung & Bandbreite",
    keywords: "history aufbewahrung tage bandbreite speedlimit zeitplan drosselung",
  },
  {
    tab: "general",
    label: "Quellen, Proxy & Webhooks",
    keywords: "mediathekview orf srf proxy yt-dlp webhook benachrichtigungen telegram ntfy discord",
  },
  {
    tab: "api",
    label: "API-Keys & Server-Secrets",
    keywords: "api key token secret tvdb tmdb srgssr passwort forward auth proxy webhook secrets",
  },
  {
    tab: "matching",
    label: "Matching, Toleranzen & Sprache",
    keywords: "fuzzy strict schwellwert mindestdauer toleranz sprache fassungen ad dgs ov omu",
  },
  {
    tab: "matching",
    label: "Sonarr, Radarr & Bestands-Sync",
    keywords: "sonarr radarr url tag cutoff inventory sync intervall",
  },
  {
    tab: "youtube",
    label: "YouTube-Katalog & Optionen",
    keywords: "youtube kanal playlist sponsorblock age cookies po-token register",
  },
  {
    tab: "cache",
    label: "Filmliste-Katalog & Caches",
    keywords: "katalog filmliste voll-sync diff cache ttl enrichment sender",
  },
  {
    tab: "system",
    label: "System, Backup & Verwaiste Dateien",
    keywords:
      "system versionen ffmpeg datenbank postgresql sqlite backup export import verwaiste orphans",
  },
];

export function searchSettingsSections(rawQuery: string): QuickJumpItem[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [];
  return SETTINGS_INDEX.filter(
    (item) => item.label.toLowerCase().includes(q) || item.keywords.includes(q)
  );
}

export function tabForSettingKey(key: WritableSettingKey): SettingsTab {
  if (key.startsWith("youtube.") || key === "provider.youtube.enabled") return "youtube";
  if (
    key.startsWith("matching.") ||
    key.startsWith("integration.") ||
    key.startsWith("inventory.")
  ) {
    return "matching";
  }
  if (key.startsWith("catalogue.") || key.startsWith("cache.")) return "cache";
  if (key === "download.autoCleanOrphans") return "system";
  return "general";
}
