import { DEFAULT_LOCALE, formatDateTimeForLocale, type Locale } from "@/lib/i18n";

export function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB", "PB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
}

export function formatDate(timestamp: number, locale: Locale = DEFAULT_LOCALE): string {
  return formatDateTimeForLocale(timestamp, locale, false);
}

export function formatDateShort(timestamp: number, locale: Locale = DEFAULT_LOCALE): string {
  return formatDateTimeForLocale(timestamp, locale, true);
}
