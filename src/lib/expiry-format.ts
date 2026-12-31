import { DEFAULT_LOCALE, translate, type Locale } from "@/lib/i18n";

const MS_PER_DAY = 86_400_000;

export interface ExpiryBadgeInfo {
  label: string;
  urgent: boolean;
  daysLeft: number;
}

/** Format a future ISO `availableUntil` timestamp into a concise locale-aware expiry label. */
export function formatExpiryBadge(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
  locale: Locale = DEFAULT_LOCALE
): ExpiryBadgeInfo | null {
  if (!iso) return null;
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs) || targetMs <= nowMs) return null;
  const diffMs = targetMs - nowMs;
  if (diffMs < MS_PER_DAY) {
    return { label: translate(locale, "expiry.today"), urgent: true, daysLeft: 0 };
  }
  const daysLeft = Math.ceil(diffMs / MS_PER_DAY);
  return {
    label:
      daysLeft === 1
        ? translate(locale, "expiry.oneDay")
        : translate(locale, "expiry.days", { days: daysLeft }),
    urgent: daysLeft <= 7,
    daysLeft,
  };
}
