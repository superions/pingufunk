/** Syntax only; preserves relative legacy paths and does not attest mount rights. */
export function isDownloadPathInput(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    new TextEncoder().encode(value).length <= 4096 &&
    !/[\u0000-\u001f\u007f]/u.test(value) &&
    !/^[a-z][a-z\d+.-]*:\/\//iu.test(value)
  );
}

/** Shared strict category syntax rule (rejects empty, `.`, `..`, path separators, control chars). */
export function isValidDownloadCategory(category: string): boolean {
  return (
    category.length > 0 &&
    category !== "." &&
    category !== ".." &&
    new TextEncoder().encode(category).length <= 240 &&
    /^[\p{L}\p{N}._-]+$/u.test(category)
  );
}

export const MAX_CUSTOM_CATEGORIES = 32;

/** Parse and validate comma-separated `download.categories` setting (max 32 unique valid names). */
export function parseCategoryListSetting(value: string): string[] | null {
  const trimmed = value.trim();
  if (!trimmed) return [];
  const raw = trimmed.split(",").map((entry) => entry.trim());
  if (raw.length > MAX_CUSTOM_CATEGORIES) return null;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of raw) {
    if (!isValidDownloadCategory(entry)) return null;
    if (!seen.has(entry)) {
      seen.add(entry);
      result.push(entry);
    }
  }
  return result;
}
