/** Parse a persisted JSON string array of alternate show/movie titles, ignoring invalid payloads. */
export function parseAliases(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter(
          (value): value is string => typeof value === "string" && value.trim().length > 0
        )
      : [];
  } catch {
    return [];
  }
}

/** Retrieval terms are not identity evidence; at most three share the caller budget. */
export function titleSearchTerms(titles: string[]): string[] {
  const terms = [...new Set(titles.map((title) => title.trim()).filter(Boolean))].slice(0, 3);
  const snapshot = terms.slice();
  for (const title of snapshot) {
    const folded = title
      .replace(/ä/g, "ae")
      .replace(/ö/g, "oe")
      .replace(/ü/g, "ue")
      .replace(/Ä/g, "Ae")
      .replace(/Ö/g, "Oe")
      .replace(/Ü/g, "Ue")
      .replace(/ß/g, "ss");
    if (terms.length < 3 && !terms.includes(folded)) terms.push(folded);
    const words = title.split(/\s+/).filter((word) => word.length >= 4);
    const distinctive =
      words.length >= 2 && title.split(/\s+/).length > 2
        ? [...words]
            .sort((a, b) => b.length - a.length)
            .slice(0, 2)
            .join(" ")
        : null;
    if (distinctive && terms.length < 3 && !terms.includes(distinctive)) terms.push(distinctive);
  }
  return terms;
}
