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
 * Strip trailing edition annotations and broadcaster film-descriptor suffixes
 * (e.g. `- Spielfilm, Frankreich/Belgien 2021`) while extracting an explicit trailing release year.
 */
export function movieSourceTitle(value: string): { title: string; year: number | null } {
  let title = value.trim();
  let year: number | null = null;
  for (let pass = 0; pass < 5; pass++) {
    const edition =
      /\s*\((?:mit Untertitel|Originalversion(?: mit Untertitel)?|Audiodeskription|Hörfassung|Englisch|Französisch|Deutsch|OV|OmU)\)\s*$/i;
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

export function normalizeMovieTitle(title: string): string {
  return title
    .normalize("NFC")
    .toLocaleLowerCase("de-DE")
    .replace(/[/:;,"'@#?$%^*+=!|<>()&]/g, "")
    .replace(/[-–—]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
