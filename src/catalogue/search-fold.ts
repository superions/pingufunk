const SPECIAL_CHAR_FOLDS: ReadonlyArray<readonly [string, string]> = [
  ["ß", "ss"],
  ["æ", "ae"],
  ["œ", "oe"],
  ["ø", "o"],
  ["ł", "l"],
  ["đ", "d"],
];

/** Fold lowercase text with ß->ss, special Latin ligatures, and NFD combining-diacritic removal. */
export function foldBasicDiacritics(value: string): string {
  let out = value.normalize("NFC").toLocaleLowerCase("de-DE");
  for (const [src, dst] of SPECIAL_CHAR_FOLDS) {
    if (out.includes(src)) out = out.replaceAll(src, dst);
  }
  return out
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .normalize("NFC");
}

/** Expand German umlauts to ASCII digraphs (`ä->ae`, `ö->oe`, `ü->ue`) before diacritic stripping. */
function foldGermanDigraphs(value: string): string {
  let out = value
    .normalize("NFC")
    .toLocaleLowerCase("de-DE")
    .replaceAll("ä", "ae")
    .replaceAll("ö", "oe")
    .replaceAll("ü", "ue");
  for (const [src, dst] of SPECIAL_CHAR_FOLDS) {
    if (out.includes(src)) out = out.replaceAll(src, dst);
  }
  return out
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .normalize("NFC");
}

/** Collapse ASCII umlaut digraphs (`ae->a`, `oe->o`, `ue->u`) so `Muenchen` also matches `München`/`Munchen`. */
function collapseAsciiDigraphs(token: string): string {
  return token.replaceAll("ae", "a").replaceAll("oe", "o").replaceAll("ue", "u");
}

// Compact German compound prefix/suffix tables for extension-free SQLite & PG compound recall
// (e.g. "Tatortreiniger" -> "reiniger", "Schwarzwaldklinik" -> "klinik", "Bergdoktor" -> "doktor").
const GERMAN_COMPOUND_PREFIXES: readonly string[] = [
  "schwarzwald",
  "deutschland",
  "duesseldorf",
  "dusseldorf",
  "gesundheit",
  "wirtschaft",
  "geschichte",
  "abenteuer",
  "geheimnis",
  "hollywood",
  "kriminal",
  "rosenheim",
  "stuttgart",
  "frankfurt",
  "muenchen",
  "munchen",
  "muenster",
  "munster",
  "hannover",
  "salzburg",
  "familien",
  "schlager",
  "schatten",
  "bodensee",
  "fernseh",
  "polizei",
  "zuerich",
  "zurich",
  "leipzig",
  "dresden",
  "hamburg",
  "kuesten",
  "kusten",
  "politik",
  "medizin",
  "technik",
  "allgaeu",
  "allgau",
  "nordsee",
  "buerger",
  "burger",
  "maenner",
  "manner",
  "spezial",
  "tatort",
  "sommer",
  "winter",
  "morgen",
  "kultur",
  "kinder",
  "sonder",
  "bundes",
  "landes",
  "doppel",
  "garten",
  "lebens",
  "liebes",
  "wasser",
  "silber",
  "europa",
  "berlin",
  "bremen",
  "bayern",
  "umwelt",
  "wissen",
  "frauen",
  "jugend",
  "ostsee",
  "krimi",
  "stadt",
  "tages",
  "nacht",
  "abend",
  "traum",
  "sport",
  "musik",
  "natur",
  "spiel",
  "haupt",
  "gross",
  "klein",
  "super",
  "insel",
  "markt",
  "feuer",
  "sturm",
  "eisen",
  "alpen",
  "rhein",
  "donau",
  "koeln",
  "koln",
  "klima",
  "reise",
  "volks",
  "profi",
  "extra",
  "unter",
  "ueber",
  "uber",
  "auto",
  "bahn",
  "berg",
  "land",
  "welt",
  "tier",
  "doku",
  "nord",
  "sued",
  "sud",
  "haus",
  "wald",
  "dorf",
  "koch",
  "geld",
  "zeit",
  "mord",
  "blut",
  "gold",
  "wien",
];

const GERMAN_COMPOUND_SUFFIXES: readonly string[] = [
  "geschichten",
  "kommission",
  "geschichte",
  "reportage",
  "kommissar",
  "ermittler",
  "geheimnis",
  "abenteuer",
  "kommando",
  "reiniger",
  "detektiv",
  "ratgeber",
  "festival",
  "zentrale",
  "polizei",
  "magazin",
  "journal",
  "spiegel",
  "bericht",
  "theater",
  "konzert",
  "kanzlei",
  "gericht",
  "meister",
  "strasse",
  "bruecke",
  "brucke",
  "schloss",
  "schatten",
  "skandal",
  "prozess",
  "station",
  "doktor",
  "klinik",
  "revier",
  "schiff",
  "report",
  "themen",
  "garten",
  "studio",
  "dienst",
  "praxis",
  "fabrik",
  "schule",
  "koenig",
  "konig",
  "fuerst",
  "furst",
  "helden",
  "gruppe",
  "grenze",
  "heimat",
  "urteil",
  "kueche",
  "kuche",
  "spuren",
  "flucht",
  "spiele",
  "morgen",
  "faelle",
  "falle",
  "wache",
  "filme",
  "schau",
  "hotel",
  "arena",
  "check",
  "tipps",
  "pokal",
  "preis",
  "nacht",
  "abend",
  "reise",
  "akten",
  "stadt",
  "insel",
  "platz",
  "licht",
  "feuer",
  "sturm",
  "kampf",
  "krieg",
  "krise",
  "markt",
  "laden",
  "kraft",
  "motor",
  "strom",
  "musik",
  "sport",
  "natur",
  "leben",
  "liebe",
  "traum",
  "arzt",
  "film",
  "doku",
  "show",
  "quiz",
  "talk",
  "zeit",
  "haus",
  "cafe",
  "kino",
  "oper",
  "test",
  "tipp",
  "pass",
  "liga",
  "gala",
  "mord",
  "fall",
  "akte",
  "spur",
  "jagd",
  "welt",
  "dorf",
  "land",
  "berg",
  "meer",
  "wald",
  "turm",
  "burg",
  "graf",
  "held",
  "star",
  "team",
  "club",
  "klub",
  "band",
  "ring",
  "werk",
  "bahn",
  "boot",
  "flug",
  "raum",
  "auto",
  "mode",
  "herz",
  "cops",
  "ruf",
];

function extractGermanCompoundSubtokens(token: string, out: Set<string>): void {
  if (token.length < 8 || !/^[a-z]+$/.test(token)) return;
  for (const prefix of GERMAN_COMPOUND_PREFIXES) {
    if (token.length <= prefix.length + 2 || !token.startsWith(prefix)) continue;
    const rawRest = token.slice(prefix.length);
    if (rawRest.length >= 4 || (prefix.length >= 5 && rawRest.length >= 3)) {
      out.add(rawRest);
    }
    // Strip German Fugenlaut (`s`, `es`, `n`, `en`) when followed by a >= 4 char stem.
    for (const fuge of ["es", "en", "s", "n"]) {
      if (rawRest.startsWith(fuge) && rawRest.length - fuge.length >= 4) {
        out.add(rawRest.slice(fuge.length));
      }
    }
    break;
  }
  for (const suffix of GERMAN_COMPOUND_SUFFIXES) {
    if (token.length <= suffix.length + 2 || !token.endsWith(suffix)) continue;
    out.add(suffix);
    break;
  }
}

/**
 * Shared extension-free search-text normalizer for both SQLite FTS5 and PostgreSQL `'simple'` GIN.
 * Emits:
 * - base folded tokens (`ß->ss`, NFD diacritic strip: `é/ç/ä/ö/ü -> e/c/a/o/u`),
 * - bidirectional German umlaut digraph variants (`München` <-> `Muenchen` <-> `Munchen`),
 * - punctuation-free joined tokens (`heute-show` -> `heuteshow`, `M.A.S.H.` -> `mash`),
 * - compact German compound suffix subtokens (`Tatortreiniger` -> `reiniger`).
 */
export function foldCatalogueSearchText(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const tokens = new Set<string>();
  const segments = trimmed.split(/\s+/);

  for (const segment of segments) {
    if (!segment) continue;
    const basicSeg = foldBasicDiacritics(segment);
    const digraphSeg = foldGermanDigraphs(segment);
    const basicParts = basicSeg.match(/[\p{L}\p{N}]+/gu) ?? [];
    const digraphParts = digraphSeg.match(/[\p{L}\p{N}]+/gu) ?? [];

    for (const part of basicParts) {
      tokens.add(part);
      const collapsed = collapseAsciiDigraphs(part);
      if (collapsed !== part) tokens.add(collapsed);
      extractGermanCompoundSubtokens(part, tokens);
    }
    for (const part of digraphParts) {
      tokens.add(part);
      extractGermanCompoundSubtokens(part, tokens);
    }

    if (basicParts.length > 1) {
      const joinedBasic = basicParts.join("");
      if (joinedBasic.length >= 2) {
        tokens.add(joinedBasic);
        const collapsed = collapseAsciiDigraphs(joinedBasic);
        if (collapsed !== joinedBasic) tokens.add(collapsed);
      }
    }
    if (digraphParts.length > 1) {
      const joinedDigraph = digraphParts.join("");
      if (joinedDigraph.length >= 2) {
        tokens.add(joinedDigraph);
      }
    }
  }

  return [...tokens].join(" ");
}

/**
 * Extract folded alphanumeric query token alternatives for a single search clause:
 * - primary folded token list (`ß->ss`, diacritics stripped),
 * - optional punctuation-free joined alternative (`heute-show` -> `heuteshow`, `M.A.S.H.` -> `mash`)
 *   when the raw query contains internal hyphens/dots/apostrophes.
 */
export function extractFoldedQueryVariants(value: string): string[][] {
  const trimmed = value.trim();
  if (!trimmed) return [];
  const basicTokens = [...new Set(foldBasicDiacritics(trimmed).match(/[\p{L}\p{N}]+/gu) ?? [])];
  if (basicTokens.length === 0) return [];

  const variants: string[][] = [basicTokens];
  const seen = new Set<string>([basicTokens.join("\0")]);

  const joinedParts: string[] = [];
  let hasJoinedSegment = false;
  for (const segment of trimmed.split(/\s+/)) {
    const parts = foldBasicDiacritics(segment).match(/[\p{L}\p{N}]+/gu) ?? [];
    if (parts.length > 1) {
      hasJoinedSegment = true;
      joinedParts.push(parts.join(""));
    } else if (parts.length === 1) {
      joinedParts.push(parts[0]);
    }
  }
  if (hasJoinedSegment && joinedParts.length > 0) {
    const uniqueJoined = [...new Set(joinedParts)];
    const key = uniqueJoined.join("\0");
    if (!seen.has(key)) {
      seen.add(key);
      variants.push(uniqueJoined);
    }
  }

  return variants;
}

/** Escape SQL LIKE metacharacters (`\`, `%`, `_`) for boundary-prefix relevance ranking. */
export function escapeSqlLikeLiteral(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}
