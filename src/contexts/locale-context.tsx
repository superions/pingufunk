"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  DEFAULT_LOCALE,
  INTL_LOCALES,
  isLocale,
  LOCALE_STORAGE_KEY,
  formatDateTimeForLocale,
  formatNumberForLocale,
  formatTimeForLocale,
  translate,
  type I18nKey,
  type Locale,
} from "@/lib/i18n";

interface LocaleContextValue {
  locale: Locale;
  intlLocale: "de-DE" | "en-US";
  setLocale: (next: Locale) => void;
  t: (key: I18nKey, params?: Record<string, string | number>) => string;
  formatDate: (unixSeconds: number) => string;
  formatDateShort: (unixSeconds: number) => string;
  formatTime: (dateOrMs: Date | number, includeSeconds?: boolean) => string;
  formatNumber: (value: number, options?: Intl.NumberFormatOptions) => string;
}

const LocaleContext = createContext<LocaleContextValue | null>(null);

function readStoredLocale(): Locale {
  if (typeof window === "undefined") return DEFAULT_LOCALE;
  try {
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    return isLocale(raw) ? raw : DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}

function applyLocaleToDocument(locale: Locale): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = locale;
}

function buildContextValue(locale: Locale, setLocale: (next: Locale) => void): LocaleContextValue {
  return {
    locale,
    intlLocale: INTL_LOCALES[locale],
    setLocale,
    t: (key, params) => translate(locale, key, params),
    formatDate: (unixSeconds) => formatDateTimeForLocale(unixSeconds, locale, false),
    formatDateShort: (unixSeconds) => formatDateTimeForLocale(unixSeconds, locale, true),
    formatTime: (dateOrMs, includeSeconds) => formatTimeForLocale(dateOrMs, locale, includeSeconds),
    formatNumber: (value, options) => formatNumberForLocale(value, locale, options),
  };
}

/** Manages persisted `de` / `en` UI language preference with `<html lang>` synchronization. */
export function LocaleProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(DEFAULT_LOCALE);

  useEffect(() => {
    const stored = readStoredLocale();
    setLocaleState(stored);
    applyLocaleToDocument(stored);
  }, []);

  useEffect(() => {
    applyLocaleToDocument(locale);
  }, [locale]);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
    } catch {
      /* Ignore storage failures in restricted contexts; in-memory selection remains active. */
    }
  }, []);

  const value = useMemo(() => buildContextValue(locale, setLocale), [locale, setLocale]);

  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}

const FALLBACK_LOCALE: LocaleContextValue = buildContextValue(DEFAULT_LOCALE, () => {});

export function useLocale(): LocaleContextValue {
  return useContext(LocaleContext) ?? FALLBACK_LOCALE;
}
