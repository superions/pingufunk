import { DE_MESSAGES, type I18nKey, type MessageDictionary } from "./de";
import { EN_MESSAGES } from "./en";

export type Locale = "de" | "en";

export const DEFAULT_LOCALE: Locale = "de";
export const LOCALE_STORAGE_KEY = "pingufunk-locale";

export const INTL_LOCALES: Readonly<Record<Locale, "de-DE" | "en-US">> = {
  de: "de-DE",
  en: "en-US",
};

const DICTIONARIES: Readonly<Record<Locale, MessageDictionary>> = {
  de: DE_MESSAGES,
  en: EN_MESSAGES,
};

export type { I18nKey };

export function isLocale(value: unknown): value is Locale {
  return value === "de" || value === "en";
}

/**
 * Resolve a typed UI message key for the selected locale with optional `{placeholder}` interpolation.
 * Pure, synchronous, and Node-free so it is safe across both Server and Client modules.
 */
export function translate(
  locale: Locale,
  key: I18nKey,
  params?: Record<string, string | number>
): string {
  const template = DICTIONARIES[locale][key];
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
  );
}

export function formatDateTimeForLocale(
  unixSeconds: number,
  locale: Locale = DEFAULT_LOCALE,
  short = false
): string {
  const options: Intl.DateTimeFormatOptions = short
    ? { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }
    : { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" };
  return new Date(unixSeconds * 1000).toLocaleDateString(INTL_LOCALES[locale], options);
}

export function formatTimeForLocale(
  dateOrMs: Date | number,
  locale: Locale = DEFAULT_LOCALE,
  includeSeconds = false
): string {
  const date = typeof dateOrMs === "number" ? new Date(dateOrMs) : dateOrMs;
  const options: Intl.DateTimeFormatOptions = includeSeconds
    ? { hour: "2-digit", minute: "2-digit", second: "2-digit" }
    : { hour: "2-digit", minute: "2-digit" };
  return date.toLocaleTimeString(INTL_LOCALES[locale], options);
}

export function formatNumberForLocale(
  value: number,
  locale: Locale = DEFAULT_LOCALE,
  options?: Intl.NumberFormatOptions
): string {
  return value.toLocaleString(INTL_LOCALES[locale], options);
}
