const MAX_TAG_FILTER_ENTRIES = 32;
const TAG_LABEL_PATTERN = /^[\p{L}\p{N}_ .:-]{1,64}$/u;

/**
 * Parse a comma-separated Arr tag filter setting (`integration.{sonarr,radarr}.tagFilter`).
 * Empty/whitespace string disables filtering (`[]`). Returns `null` on invalid characters or overflow.
 */
export function parseArrTagFilterSetting(raw: string): string[] | null {
  if (raw.length > 2048) return null;
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const part of trimmed.split(",")) {
    const label = part.trim();
    if (!label) continue;
    if (!TAG_LABEL_PATTERN.test(label)) return null;
    const key = label.normalize("NFC").toLocaleLowerCase("de-DE");
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(label);
    if (tags.length > MAX_TAG_FILTER_ENTRIES) return null;
  }
  return tags;
}

/** Parse a stored tag filter setting fail-softly into normalized lowercase labels (`[]` = allow all). */
export function readArrTagFilter(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const parsed = parseArrTagFilterSetting(raw);
  return parsed ? parsed.map((tag) => tag.normalize("NFC").toLocaleLowerCase("de-DE")) : [];
}

/**
 * Return true when no tag filter is configured or at least one item tag matches the filter
 * (case-insensitive). Empty filter leaves all existing inventory behavior unchanged.
 */
export function matchesArrTagFilter(
  itemTags: readonly string[] | null | undefined,
  filterTags: readonly string[] | null | undefined
): boolean {
  if (!filterTags || filterTags.length === 0) return true;
  if (!itemTags || itemTags.length === 0) return false;
  const allowed = new Set(
    filterTags.map((t) => t.normalize("NFC").trim().toLocaleLowerCase("de-DE"))
  );
  return itemTags.some((tag) =>
    allowed.has(tag.normalize("NFC").trim().toLocaleLowerCase("de-DE"))
  );
}
