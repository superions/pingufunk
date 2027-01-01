import type { ApiResultItem, TvdbEpisode } from "@/types";
import { extractSequelInfo, hasSequelNumberConflict } from "./movie-sequel";

const GERMAN_NUMBER_WORDS: Readonly<Record<string, string>> = {
  eins: "1",
  eine: "1",
  einen: "1",
  einem: "1",
  einer: "1",
  zwei: "2",
  drei: "3",
  vier: "4",
  fuenf: "5",
  sechs: "6",
  sieben: "7",
  acht: "8",
  neun: "9",
  zehn: "10",
  elf: "11",
  zwoelf: "12",
  erster: "1",
  erste: "1",
  zweiter: "2",
  zweite: "2",
  dritter: "3",
  dritte: "3",
  vierter: "4",
  vierte: "4",
  fuenfter: "5",
  fuenfte: "5",
  sechster: "6",
  sechste: "6",
};

/** Canonical German-aware normalization folding umlauts and collapsing whitespace. */
export function normalizeMatchText(value: string): string {
  return value
    .normalize("NFC")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleLowerCase("de-DE")
    .replaceAll("ä", "ae")
    .replaceAll("ö", "oe")
    .replaceAll("ü", "ue")
    .replaceAll("ß", "ss");
}

/** Canonical topic key folding case, umlauts/ß, dashes, and extra whitespace. */
export function normalizeTopicKey(value: string): string {
  return normalizeMatchText(value)
    .replace(/[-–—\u2010\u2011]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Normalize an episode title for canonical comparison:
 * folds intra-word hyphens (`Schmale-Schultern` <-> `Schmale Schultern`) and
 * optionally maps small German number words (`Teil zwei` <-> `Teil 2`).
 */
export function normalizeEpisodeTitle(value: string): string {
  return normalizeMatchText(value).replace(/(?<=\p{L})[-\u2010\u2011](?=\p{L})/gu, " ");
}

export function normalizeEpisodeTitleWithNumbers(value: string): string {
  return normalizeEpisodeTitle(value).replace(/\b([a-z]+)\b/g, (word) => {
    return GERMAN_NUMBER_WORDS[word] ?? word;
  });
}

/**
 * Extract generalized multi-part notation from a title across ALL broadcasters
 * (ARD, ZDF, 3sat, ORF, SRF, ARTE): `(1/6)`, `(2 / 6)`, `Teil 1 von 6`.
 */
export function parseMultiPartNotation(title: string): { part: number; total: number } | null {
  const slash = /\((\d{1,3})\s*\/\s*(\d{1,3})\)/.exec(title);
  if (slash) {
    const part = Number(slash[1]);
    const total = Number(slash[2]);
    if (part >= 1 && total >= 2 && part <= total) return { part, total };
  }
  const teilVon = /\bTeil\s+(\d{1,3})\s+von\s+(\d{1,3})\b/i.exec(title);
  if (teilVon) {
    const part = Number(teilVon[1]);
    const total = Number(teilVon[2]);
    if (part >= 1 && total >= 2 && part <= total) return { part, total };
  }
  return null;
}

const BROADCAST_FILM_FORMAT_SUFFIX =
  /\s*[-–—]\s*(?:Spielfilm|Fernsehfilm|TV-Film|Dokumentarfilm|Kriminalfilm|Abenteuerfilm|Liebesfilm|Historienfilm|Science-Fiction-Film|Animationsfilm|Zeichentrickfilm)(?:,\s+(?:(?!\s[-–—]\s)[^()])+)?$/i;
const BROADCAST_FILM_GENRE_COUNTRY_SUFFIX =
  /\s*[-–—]\s*(?:Thriller|Drama|Komödie|Tragikomödie|Melodram|Western|Krimi),\s+(?:(?!\s[-–—]\s)[^()])+$/i;

/**
 * Explicit German public-broadcaster film-series prefixes stripped only when
 * followed by a title separator (`:`, `–`, `—`, or whitespace-delimited `-`)
 * and a non-empty remainder. ASCII `-` requires adjacent whitespace so compound
 * words like `Spielfilm-Klassiker` are never split.
 */
const BROADCAST_FILM_SERIES_PREFIX =
  /^(?:SommerKino\s+im\s+Ersten|FilmMittwoch\s+im\s+Ersten|FilmDienstag\s+im\s+Ersten|Fernsehfilm\s+der\s+Woche|Montagskino|Kino\s+im\s+Zweiten|arte(?:\s*[-–—\u2010\u2011]\s*|\s+)Kino|3sat(?:\s*[-–—\u2010\u2011]\s*|\s+)Film|Spielfilm)(?:\s*:\s*|\s*[–—]\s*|\s+-\s*|\s*-\s+)/i;

const LEADING_TITLE_SEPARATOR = /^(?:\s*:\s*|\s*[–—]\s*|\s+-\s*|\s*-\s+)/;

/** Generic episode/part markers that must never pass as exact movie titles after topic stripping. */
const GENERIC_EPISODE_OR_PART_REMAINDER =
  /^(?:(?:teil|folge|episode|part|kapitel|chapter)\s+(?:\d{1,4}|[ivxlcdm]{1,6})(?:\s*(?:von|of|\/)\s*\d{1,4})?|ep\.\s*\d{1,4}|ep\s+\d{1,4}|\d{1,4}\.?\s+(?:teil|folge|episode|part|kapitel|chapter)(?:\s*(?:von|of|\/)\s*\d{1,4})?|staffel\s+\d{1,3}(?:[\s,.-]+(?:folge|episode|teil)\s+\d{1,4})?|s\d{1,3}\s*e\d{1,4}|\(?\d{1,3}\s*(?:\/|von|of)\s*\d{1,3}\)?)$/i;

function stripBroadcastFilmSeriesPrefixes(value: string): string {
  let title = value.trim();
  for (let pass = 0; pass < 2; pass++) {
    const prefixMatch = BROADCAST_FILM_SERIES_PREFIX.exec(title);
    if (!prefixMatch) break;
    const stripped = title.slice(prefixMatch[0].length).trim();
    if (stripped.length === 0 || normalizeMovieTitle(stripped).length === 0) break;
    title = stripped;
  }
  return title;
}

function stripMovieSuffixesAndYear(value: string): { title: string; year: number | null } {
  let title = value.trim();
  let year: number | null = null;
  for (let pass = 0; pass < 5; pass++) {
    const edition =
      /\s*\((?:mit Untertitel|Originalversion(?: mit Untertitel)?|Originalfassung|Originalton|Audiodeskription|Hörfassung|klare Sprache|Gebärdensprache|Österreichische Gebärdensprache|Englisch|Französisch|Deutsch|OV|OmU|OmdU|AD|DGS|ÖGS|OEGS)\)\s*$/i;
    if (edition.test(title)) {
      title = title.replace(edition, "").trim();
      continue;
    }
    const match = /\s+(?:\((19\d{2}|20\d{2})\)|(19\d{2}|20\d{2}))$/.exec(title);
    if (match) {
      const found = Number(match[1] ?? match[2]);
      if (year !== null && year !== found) return { title: value, year: null };
      year = found;
      title = title.slice(0, match.index).trim();
      continue;
    }
    const descriptorMatch =
      BROADCAST_FILM_FORMAT_SUFFIX.exec(title) ?? BROADCAST_FILM_GENRE_COUNTRY_SUFFIX.exec(title);
    if (descriptorMatch && descriptorMatch.index > 0) {
      const stripped = title.slice(0, descriptorMatch.index).trim();
      if (stripped.length > 0) {
        title = stripped;
        continue;
      }
    }
    break;
  }
  return { title, year };
}

/**
 * Strip trailing edition annotations, broadcaster film-descriptor suffixes, and
 * leading documented public-broadcaster film-series prefixes while extracting an
 * explicit trailing release year. Fails closed on conflicting years or empty remainders.
 */
export function movieSourceTitle(value: string): { title: string; year: number | null } {
  const prePrefix = stripMovieSuffixesAndYear(value);
  // Strip documented broadcaster slot prefixes after suffix/year removal so
  // prefix-only titles like "SommerKino im Ersten: (2023)" never collapse to "".
  return { title: stripBroadcastFilmSeriesPrefixes(prePrefix.title), year: prePrefix.year };
}

export function normalizeMovieTitle(title: string): string {
  return title
    .normalize("NFC")
    .toLocaleLowerCase("de-DE")
    .replaceAll("ä", "ae")
    .replaceAll("ö", "oe")
    .replaceAll("ü", "ue")
    .replaceAll("ß", "ss")
    .replaceAll("œ", "oe")
    .replaceAll("æ", "ae")
    .replaceAll("ø", "o")
    .replaceAll("ł", "l")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .normalize("NFC")
    .replace(/[/:;,"'@#?$%^*+=!|<>()&]/g, "")
    .replace(/[-–—]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Extract a verified production year from item metadata or German broadcast lead-in text. */
export function sourceProductionYear(item: ApiResultItem): number | null {
  if (
    typeof item.productionYear === "number" &&
    Number.isSafeInteger(item.productionYear) &&
    item.productionYear >= 1800 &&
    item.productionYear <= 2199
  ) {
    return item.productionYear;
  }
  const labeledYear = item.description.match(
    /^(?:Fernsehfilm|Spielfilm)\s+[^\d+\r\n]{1,80}\s+((?:19|20)\d{2})(?=\s*(?:\+{3}|$))/iu
  );
  return labeledYear ? Number(labeledYear[1]) : null;
}

/** Resolve the authoritative source release year for a movie candidate (title year takes precedence). */
export function resolveSourceMovieYear(
  titleYear: number | null,
  item: ApiResultItem
): number | null {
  return titleYear ?? sourceProductionYear(item);
}

function collapseMatchWhitespace(value: string): string {
  return value.normalize("NFC").trim().replace(/\s+/g, " ");
}

/**
 * Strip a leading `${itemTopic}` + separator (`:`, `–`, `—`, or whitespace-delimited `-`)
 * from an already cleaned movie title using case-insensitive NFC comparison.
 */
function stripTopicPrefix(cleanedTitle: string, rawTopic: string): string | null {
  const topic = collapseMatchWhitespace(rawTopic);
  if (topic.length === 0) return null;
  const titleLower = collapseMatchWhitespace(cleanedTitle).toLocaleLowerCase("de-DE");
  const topicLower = topic.toLocaleLowerCase("de-DE");
  if (!titleLower.startsWith(topicLower)) return null;
  const sep = LEADING_TITLE_SEPARATOR.exec(titleLower.slice(topicLower.length));
  if (!sep) return null;
  const remainder = titleLower.slice(topicLower.length + sep[0].length).trim();
  return remainder.length > 0 ? remainder : null;
}

/**
 * Fail-closed gate for topic-stripped remainders: requires >= 2 characters,
 * rejects purely numeric strings and generic episode/part markers so series
 * instalments like `James Bond 007 - Teil 1` never masquerade as exact films.
 */
function isAllowedTopicPrefixRemainder(rawRemainder: string, normalizedRemainder: string): boolean {
  if (rawRemainder.length < 2 || normalizedRemainder.length < 2) return false;
  if (/^[\d\s.,/+-]+$/.test(rawRemainder) || /^[\d\s.]+$/.test(normalizedRemainder)) return false;
  if (
    GENERIC_EPISODE_OR_PART_REMAINDER.test(rawRemainder) ||
    GENERIC_EPISODE_OR_PART_REMAINDER.test(normalizedRemainder) ||
    GENERIC_EPISODE_OR_PART_REMAINDER.test(normalizeEpisodeTitleWithNumbers(rawRemainder))
  ) {
    return false;
  }
  return true;
}

export interface MovieTitleMatchResolution {
  source: { title: string; year: number | null };
  normalizedTitle: string;
  normalizedTopic: string;
  exact: boolean;
  plausible: boolean;
  matchedBy: "title" | "topic_prefix" | null;
}

/**
 * Single shared movie title matcher for both live search (`src/matching/movies.ts`)
 * and the dry-run match debugger (`src/matching/explain-movie.ts`).
 *
 * Precedence (strictly fail-closed):
 *   1. Exact match after `movieSourceTitle` + `normalizeMovieTitle`.
 *   2. Exact match on a validated remainder after stripping `${itemTopic}` + separator
 *      (>= 2 chars, non-numeric, no generic `Teil`/`Folge`/`Episode`/`Part` marker).
 *   3. Plausible fallback only (never sets `exact: true`).
 */
export function resolveMovieTitleMatch(
  itemTitle: string,
  itemTopic: string,
  normalizedNames: readonly string[]
): MovieTitleMatchResolution {
  const prePrefix = stripMovieSuffixesAndYear(itemTitle);
  const source = { title: stripBroadcastFilmSeriesPrefixes(prePrefix.title), year: prePrefix.year };
  const normalizedTitle = normalizeMovieTitle(source.title);
  const normalizedTopic = normalizeMovieTitle(itemTopic);
  const validNames = normalizedNames.filter((name) => name.length > 0);

  if (normalizedTitle.length > 0 && validNames.includes(normalizedTitle)) {
    return {
      source,
      normalizedTitle,
      normalizedTopic,
      exact: true,
      plausible: true,
      matchedBy: "title",
    };
  }

  const rawTopicRemainder =
    stripTopicPrefix(source.title, itemTopic) ?? stripTopicPrefix(prePrefix.title, itemTopic);
  if (rawTopicRemainder !== null) {
    const topicRemainder = stripBroadcastFilmSeriesPrefixes(rawTopicRemainder);
    const normalizedRemainder = normalizeMovieTitle(topicRemainder);
    if (
      isAllowedTopicPrefixRemainder(topicRemainder, normalizedRemainder) &&
      validNames.includes(normalizedRemainder)
    ) {
      return {
        source,
        normalizedTitle: normalizedRemainder,
        normalizedTopic,
        exact: true,
        plausible: true,
        matchedBy: "topic_prefix",
      };
    }
  }

  const topicPlausible =
    normalizedTopic.length > 0 &&
    validNames.includes(normalizedTopic) &&
    !hasSequelNumberConflict(normalizedTopic, normalizedTitle, true);

  const plausible =
    topicPlausible ||
    validNames.some((name) => {
      if (hasSequelNumberConflict(name, normalizedTitle)) return false;
      // Preserve subtitled variants of multi-token titles (e.g. "Terminator 2 – Tag der Abrechnung",
      // "Malcolm X – Director's Cut", "Apollo 13 – Director's Cut") without widening 1-word titles.
      if (name.includes(" ") && normalizedTitle.startsWith(`${name} `)) return true;
      if (
        normalizedTitle.includes(" ") &&
        extractSequelInfo(normalizedTitle).number !== null &&
        name.startsWith(`${normalizedTitle} `)
      ) {
        return true;
      }
      const words = [...new Set(name.split(" ").filter((word) => word.length >= 3))];
      if (words.length < 2) return false;
      const sourceWords = new Set(normalizedTitle.split(" "));
      // Require both significant words for 2-word titles (never match "Men in Black" on "black"
      // alone) and >= 60% unique token coverage for longer titles.
      const requiredMatches = words.length === 2 ? 2 : Math.ceil(words.length * 0.6);
      return words.filter((word) => sourceWords.has(word)).length >= requiredMatches;
    });

  return {
    source,
    normalizedTitle,
    normalizedTopic,
    exact: false,
    plausible,
    matchedBy: null,
  };
}

function normalizeRulesetComparison(str: string): string {
  return normalizeMatchText(str)
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

function levenshteinDistance(a: string, b: string): number {
  const matrix: number[][] = [];
  for (let i = 0; i <= b.length; i++) matrix[i] = [i];
  for (let j = 0; j <= a.length; j++) matrix[0][j] = j;
  for (let i = 1; i <= b.length; i++) {
    for (let j = 1; j <= a.length; j++) {
      matrix[i][j] =
        b.charAt(i - 1) === a.charAt(j - 1)
          ? matrix[i - 1][j - 1]
          : Math.min(matrix[i - 1][j - 1] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j] + 1);
    }
  }
  return matrix[b.length][a.length];
}

function calculateTitleSimilarity(str1: string, str2: string): number {
  const s1 = normalizeRulesetComparison(str1);
  const s2 = normalizeRulesetComparison(str2);
  if (s1 === s2) return 1.0;
  if (!s1 || !s2) return 0.0;
  const maxLen = Math.max(s1.length, s2.length);
  return (maxLen - levenshteinDistance(s1, s2)) / maxLen;
}

function containsWholeWords(haystack: string, needle: string): boolean {
  if (!needle || needle.length < 3 || haystack.length < needle.length) return false;
  let start = 0;
  while (start <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, start);
    if (idx === -1) return false;
    const beforeOk = idx === 0 || haystack[idx - 1] === " ";
    const end = idx + needle.length;
    const afterOk = end === haystack.length || haystack[end] === " ";
    if (beforeOk && afterOk) return true;
    start = idx + 1;
  }
  return false;
}

/**
 * Match an extracted ruleset episode title against primary and cross-language alternate titles.
 * - `matchMode === "exact"` (`ItemTitleExact`): requires strict normalized equality (or exact
 *   similarity `>= threshold` in fuzzy mode), never accepting loose substring containment.
 * - `matchMode === "includes"` (`ItemTitleIncludes`): checks exact equality first, then an
 *   unambiguous word-boundary substring match, then fuzzy similarity when `strategy === "fuzzy"`.
 */
export function matchRulesetEpisodeByTitle(
  extractedTitle: string,
  episodes: TvdbEpisode[],
  strategy: "fuzzy" | "strict",
  threshold: number,
  matchMode: "exact" | "includes" = "includes"
): TvdbEpisode | null {
  const normalizedExtracted = normalizeRulesetComparison(extractedTitle);
  if (!normalizedExtracted) return null;

  const exactMatches = episodes.filter((ep) =>
    [ep.name, ...(ep.alternateNames ?? [])].some(
      (candidate) => normalizeRulesetComparison(candidate) === normalizedExtracted
    )
  );
  if (exactMatches.length === 1) return exactMatches[0];
  if (exactMatches.length > 1) return null;

  if (matchMode === "exact") {
    if (strategy === "strict") return null;
    // In fuzzy mode, `ItemTitleExact` still guards against large length/substring drift.
    let bestMatch: TvdbEpisode | null = null;
    let bestScore = 0;
    let tied = false;
    for (const ep of episodes) {
      let epBest = 0;
      for (const candidate of [ep.name, ...(ep.alternateNames ?? [])]) {
        const score = calculateTitleSimilarity(extractedTitle, candidate);
        if (score > epBest) epBest = score;
      }
      if (epBest >= threshold) {
        if (epBest > bestScore) {
          bestScore = epBest;
          bestMatch = ep;
          tied = false;
        } else if (epBest === bestScore) {
          tied = true;
        }
      }
    }
    return tied ? null : bestMatch;
  }

  // `ItemTitleIncludes`: check unambiguous whole-word containment before fuzzy fallback.
  const includesMatches = episodes.filter((ep) =>
    [ep.name, ...(ep.alternateNames ?? [])].some((candidate) => {
      const normalizedCandidate = normalizeRulesetComparison(candidate);
      return (
        containsWholeWords(normalizedExtracted, normalizedCandidate) ||
        containsWholeWords(normalizedCandidate, normalizedExtracted)
      );
    })
  );
  if (includesMatches.length === 1) return includesMatches[0];
  if (includesMatches.length > 1) return null;

  if (strategy === "strict") return null;
  let bestMatch: TvdbEpisode | null = null;
  let bestScore = 0;
  let tied = false;
  for (const ep of episodes) {
    let epBest = 0;
    for (const candidate of [ep.name, ...(ep.alternateNames ?? [])]) {
      const score = calculateTitleSimilarity(extractedTitle, candidate);
      if (score > epBest) epBest = score;
    }
    if (epBest >= threshold) {
      if (epBest > bestScore) {
        bestScore = epBest;
        bestMatch = ep;
        tied = false;
      } else if (epBest === bestScore) {
        tied = true;
      }
    }
  }
  return tied ? null : bestMatch;
}
