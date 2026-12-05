const MS_PER_DAY = 86_400_000;

export interface ExpiryBadgeInfo {
  label: string;
  urgent: boolean;
  daysLeft: number;
}

/** Format a future ISO `availableUntil` timestamp into a concise German expiry label. */
export function formatExpiryBadge(
  iso: string | null | undefined,
  nowMs: number = Date.now()
): ExpiryBadgeInfo | null {
  if (!iso) return null;
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs) || targetMs <= nowMs) return null;
  const diffMs = targetMs - nowMs;
  if (diffMs < MS_PER_DAY) {
    return { label: "Läuft heute ab", urgent: true, daysLeft: 0 };
  }
  const daysLeft = Math.ceil(diffMs / MS_PER_DAY);
  return {
    label: daysLeft === 1 ? "Läuft in 1 Tag ab" : `Läuft in ${daysLeft} Tagen ab`,
    urgent: daysLeft <= 7,
    daysLeft,
  };
}
