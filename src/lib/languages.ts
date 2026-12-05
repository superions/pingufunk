export interface LanguageEntry {
  /** Canonical ISO 639-1 (2-letter) or special code (`multi`, `und`). */
  readonly iso639_1: string;
  /** ISO 639-2/T (terminological 3-letter, preferred by FFmpeg/MKV). */
  readonly iso639_2t: string;
  /** ISO 639-2/B (bibliographic 3-letter, e.g. `ger`, `fre`, `dut`). */
  readonly iso639_2b: string;
  /** English Newznab / Sonarr / Radarr / Prowlarr language name. */
  readonly newznabName: string;
  /** German UI display name. */
  readonly germanName: string;
  /** Standardized scene / Arr release-title language tag (or null for `und`). */
  readonly releaseTag: string | null;
  /** FFmpeg stream metadata language tag (ISO 639-2/T). */
  readonly ffmpegCode: string;
  /** Additional recognized aliases (lowercased). */
  readonly aliases?: readonly string[];
}

/**
 * Complete standardized ISO-639 / Arr / Newznab / FFmpeg language registry.
 * Single Source of Truth across language policy, edition classification,
 * release naming, Newznab attributes, source modules, and audio tagging.
 */
export const ALL_LANGUAGES: readonly LanguageEntry[] = [
  {
    iso639_1: "de",
    iso639_2t: "deu",
    iso639_2b: "ger",
    newznabName: "German",
    germanName: "Deutsch",
    releaseTag: "GERMAN",
    ffmpegCode: "deu",
    aliases: ["deutsch", "allemand"],
  },
  {
    iso639_1: "en",
    iso639_2t: "eng",
    iso639_2b: "eng",
    newznabName: "English",
    germanName: "Englisch",
    releaseTag: "ENGLISH",
    ffmpegCode: "eng",
    aliases: ["englisch", "anglais"],
  },
  {
    iso639_1: "fr",
    iso639_2t: "fra",
    iso639_2b: "fre",
    newznabName: "French",
    germanName: "Französisch",
    releaseTag: "FRENCH",
    ffmpegCode: "fra",
    aliases: ["franzoesisch", "französisch", "français", "francais"],
  },
  {
    iso639_1: "it",
    iso639_2t: "ita",
    iso639_2b: "ita",
    newznabName: "Italian",
    germanName: "Italienisch",
    releaseTag: "ITALIAN",
    ffmpegCode: "ita",
    aliases: ["italienisch", "italiano"],
  },
  {
    iso639_1: "es",
    iso639_2t: "spa",
    iso639_2b: "spa",
    newznabName: "Spanish",
    germanName: "Spanisch",
    releaseTag: "SPANISH",
    ffmpegCode: "spa",
    aliases: ["spanisch", "español", "espanol", "castilian"],
  },
  {
    iso639_1: "nl",
    iso639_2t: "nld",
    iso639_2b: "dut",
    newznabName: "Dutch",
    germanName: "Niederländisch",
    releaseTag: "DUTCH",
    ffmpegCode: "nld",
    aliases: ["niederlaendisch", "niederländisch", "nederlands", "flemish"],
  },
  {
    iso639_1: "pl",
    iso639_2t: "pol",
    iso639_2b: "pol",
    newznabName: "Polish",
    germanName: "Polnisch",
    releaseTag: "POLISH",
    ffmpegCode: "pol",
    aliases: ["polnisch", "polski"],
  },
  {
    iso639_1: "pt",
    iso639_2t: "por",
    iso639_2b: "por",
    newznabName: "Portuguese",
    germanName: "Portugiesisch",
    releaseTag: "PORTUGUESE",
    ffmpegCode: "por",
    aliases: ["portugiesisch", "português", "portugues"],
  },
  {
    iso639_1: "ja",
    iso639_2t: "jpn",
    iso639_2b: "jpn",
    newznabName: "Japanese",
    germanName: "Japanisch",
    releaseTag: "JAPANESE",
    ffmpegCode: "jpn",
    aliases: ["japanisch"],
  },
  {
    iso639_1: "ko",
    iso639_2t: "kor",
    iso639_2b: "kor",
    newznabName: "Korean",
    germanName: "Koreanisch",
    releaseTag: "KOREAN",
    ffmpegCode: "kor",
    aliases: ["koreanisch"],
  },
  {
    iso639_1: "zh",
    iso639_2t: "zho",
    iso639_2b: "chi",
    newznabName: "Chinese",
    germanName: "Chinesisch",
    releaseTag: "CHINESE",
    ffmpegCode: "zho",
    aliases: ["chinesisch", "mandarin", "cantonese", "cmn", "yue"],
  },
  {
    iso639_1: "ru",
    iso639_2t: "rus",
    iso639_2b: "rus",
    newznabName: "Russian",
    germanName: "Russisch",
    releaseTag: "RUSSIAN",
    ffmpegCode: "rus",
    aliases: ["russisch"],
  },
  {
    iso639_1: "sv",
    iso639_2t: "swe",
    iso639_2b: "swe",
    newznabName: "Swedish",
    germanName: "Schwedisch",
    releaseTag: "SWEDISH",
    ffmpegCode: "swe",
    aliases: ["schwedisch", "svenska"],
  },
  {
    iso639_1: "da",
    iso639_2t: "dan",
    iso639_2b: "dan",
    newznabName: "Danish",
    germanName: "Dänisch",
    releaseTag: "DANISH",
    ffmpegCode: "dan",
    aliases: ["daenisch", "dänisch", "dansk"],
  },
  {
    iso639_1: "no",
    iso639_2t: "nor",
    iso639_2b: "nor",
    newznabName: "Norwegian",
    germanName: "Norwegisch",
    releaseTag: "NORWEGIAN",
    ffmpegCode: "nor",
    aliases: ["norwegisch", "norsk"],
  },
  {
    iso639_1: "nb",
    iso639_2t: "nob",
    iso639_2b: "nob",
    newznabName: "Norwegian",
    germanName: "Norwegisch (Bokmål)",
    releaseTag: "NORWEGIAN",
    ffmpegCode: "nob",
    aliases: ["bokmal", "bokmål"],
  },
  {
    iso639_1: "nn",
    iso639_2t: "nno",
    iso639_2b: "nno",
    newznabName: "Norwegian",
    germanName: "Norwegisch (Nynorsk)",
    releaseTag: "NORWEGIAN",
    ffmpegCode: "nno",
    aliases: ["nynorsk"],
  },
  {
    iso639_1: "fi",
    iso639_2t: "fin",
    iso639_2b: "fin",
    newznabName: "Finnish",
    germanName: "Finnisch",
    releaseTag: "FINNISH",
    ffmpegCode: "fin",
    aliases: ["finnisch", "suomi"],
  },
  {
    iso639_1: "cs",
    iso639_2t: "ces",
    iso639_2b: "cze",
    newznabName: "Czech",
    germanName: "Tschechisch",
    releaseTag: "CZECH",
    ffmpegCode: "ces",
    aliases: ["tschechisch", "čeština", "cestina"],
  },
  {
    iso639_1: "tr",
    iso639_2t: "tur",
    iso639_2b: "tur",
    newznabName: "Turkish",
    germanName: "Türkisch",
    releaseTag: "TURKISH",
    ffmpegCode: "tur",
    aliases: ["tuerkisch", "türkisch", "türkçe"],
  },
  {
    iso639_1: "ar",
    iso639_2t: "ara",
    iso639_2b: "ara",
    newznabName: "Arabic",
    germanName: "Arabisch",
    releaseTag: "ARABIC",
    ffmpegCode: "ara",
    aliases: ["arabisch"],
  },
  {
    iso639_1: "uk",
    iso639_2t: "ukr",
    iso639_2b: "ukr",
    newznabName: "Ukrainian",
    germanName: "Ukrainisch",
    releaseTag: "UKRAINIAN",
    ffmpegCode: "ukr",
    aliases: ["ukrainisch"],
  },
  {
    iso639_1: "hu",
    iso639_2t: "hun",
    iso639_2b: "hun",
    newznabName: "Hungarian",
    germanName: "Ungarisch",
    releaseTag: "HUNGARIAN",
    ffmpegCode: "hun",
    aliases: ["ungarisch", "magyar"],
  },
  {
    iso639_1: "ro",
    iso639_2t: "ron",
    iso639_2b: "rum",
    newznabName: "Romanian",
    germanName: "Rumänisch",
    releaseTag: "ROMANIAN",
    ffmpegCode: "ron",
    aliases: ["rumaenisch", "rumänisch", "română"],
  },
  {
    iso639_1: "el",
    iso639_2t: "ell",
    iso639_2b: "gre",
    newznabName: "Greek",
    germanName: "Griechisch",
    releaseTag: "GREEK",
    ffmpegCode: "ell",
    aliases: ["griechisch"],
  },
  {
    iso639_1: "he",
    iso639_2t: "heb",
    iso639_2b: "heb",
    newznabName: "Hebrew",
    germanName: "Hebräisch",
    releaseTag: "HEBREW",
    ffmpegCode: "heb",
    aliases: ["hebraeisch", "hebräisch", "iw"],
  },
  {
    iso639_1: "hi",
    iso639_2t: "hin",
    iso639_2b: "hin",
    newznabName: "Hindi",
    germanName: "Hindi",
    releaseTag: "HINDI",
    ffmpegCode: "hin",
  },
  {
    iso639_1: "hr",
    iso639_2t: "hrv",
    iso639_2b: "hrv",
    newznabName: "Croatian",
    germanName: "Kroatisch",
    releaseTag: "CROATIAN",
    ffmpegCode: "hrv",
    aliases: ["kroatisch", "scr"],
  },
  {
    iso639_1: "sk",
    iso639_2t: "slk",
    iso639_2b: "slo",
    newznabName: "Slovak",
    germanName: "Slowakisch",
    releaseTag: "SLOVAK",
    ffmpegCode: "slk",
    aliases: ["slowakisch"],
  },
  {
    iso639_1: "sl",
    iso639_2t: "slv",
    iso639_2b: "slv",
    newznabName: "Slovenian",
    germanName: "Slowenisch",
    releaseTag: "SLOVENIAN",
    ffmpegCode: "slv",
    aliases: ["slowenisch", "slovene"],
  },
  {
    iso639_1: "bg",
    iso639_2t: "bul",
    iso639_2b: "bul",
    newznabName: "Bulgarian",
    germanName: "Bulgarisch",
    releaseTag: "BULGARIAN",
    ffmpegCode: "bul",
    aliases: ["bulgarisch"],
  },
  {
    iso639_1: "sr",
    iso639_2t: "srp",
    iso639_2b: "srp",
    newznabName: "Serbian",
    germanName: "Serbisch",
    releaseTag: "SERBIAN",
    ffmpegCode: "srp",
    aliases: ["serbisch", "scc"],
  },
  {
    iso639_1: "ca",
    iso639_2t: "cat",
    iso639_2b: "cat",
    newznabName: "Catalan",
    germanName: "Katalanisch",
    releaseTag: "CATALAN",
    ffmpegCode: "cat",
    aliases: ["katalanisch", "català"],
  },
  {
    iso639_1: "eu",
    iso639_2t: "eus",
    iso639_2b: "baq",
    newznabName: "Basque",
    germanName: "Baskisch",
    releaseTag: "BASQUE",
    ffmpegCode: "eus",
    aliases: ["baskisch", "euskara"],
  },
  {
    iso639_1: "gl",
    iso639_2t: "glg",
    iso639_2b: "glg",
    newznabName: "Galician",
    germanName: "Galicisch",
    releaseTag: "GALICIAN",
    ffmpegCode: "glg",
    aliases: ["galicisch", "galego"],
  },
  {
    iso639_1: "rm",
    iso639_2t: "roh",
    iso639_2b: "roh",
    newznabName: "Romansh",
    germanName: "Rätoromanisch",
    releaseTag: "ROMANSH",
    ffmpegCode: "roh",
    aliases: ["raetoromanisch", "rätoromanisch", "rumantsch"],
  },
  {
    iso639_1: "lb",
    iso639_2t: "ltz",
    iso639_2b: "ltz",
    newznabName: "Luxembourgish",
    germanName: "Luxemburgisch",
    releaseTag: "LUXEMBOURGISH",
    ffmpegCode: "ltz",
    aliases: ["luxemburgisch", "lëtzebuergesch"],
  },
  {
    iso639_1: "is",
    iso639_2t: "isl",
    iso639_2b: "ice",
    newznabName: "Icelandic",
    germanName: "Isländisch",
    releaseTag: "ICELANDIC",
    ffmpegCode: "isl",
    aliases: ["islaendisch", "isländisch"],
  },
  {
    iso639_1: "et",
    iso639_2t: "est",
    iso639_2b: "est",
    newznabName: "Estonian",
    germanName: "Estnisch",
    releaseTag: "ESTONIAN",
    ffmpegCode: "est",
    aliases: ["estnisch"],
  },
  {
    iso639_1: "lv",
    iso639_2t: "lav",
    iso639_2b: "lav",
    newznabName: "Latvian",
    germanName: "Lettisch",
    releaseTag: "LATVIAN",
    ffmpegCode: "lav",
    aliases: ["lettisch"],
  },
  {
    iso639_1: "lt",
    iso639_2t: "lit",
    iso639_2b: "lit",
    newznabName: "Lithuanian",
    germanName: "Litauisch",
    releaseTag: "LITHUANIAN",
    ffmpegCode: "lit",
    aliases: ["litauisch"],
  },
  {
    iso639_1: "th",
    iso639_2t: "tha",
    iso639_2b: "tha",
    newznabName: "Thai",
    germanName: "Thailändisch",
    releaseTag: "THAI",
    ffmpegCode: "tha",
    aliases: ["thailaendisch", "thailändisch"],
  },
  {
    iso639_1: "vi",
    iso639_2t: "vie",
    iso639_2b: "vie",
    newznabName: "Vietnamese",
    germanName: "Vietnamesisch",
    releaseTag: "VIETNAMESE",
    ffmpegCode: "vie",
    aliases: ["vietnamesisch"],
  },
  {
    iso639_1: "id",
    iso639_2t: "ind",
    iso639_2b: "ind",
    newznabName: "Indonesian",
    germanName: "Indonesisch",
    releaseTag: "INDONESIAN",
    ffmpegCode: "ind",
    aliases: ["indonesisch", "in"],
  },
  {
    iso639_1: "ms",
    iso639_2t: "msa",
    iso639_2b: "may",
    newznabName: "Malay",
    germanName: "Malaiisch",
    releaseTag: "MALAY",
    ffmpegCode: "msa",
    aliases: ["malaiisch"],
  },
  {
    iso639_1: "fa",
    iso639_2t: "fas",
    iso639_2b: "per",
    newznabName: "Persian",
    germanName: "Persisch",
    releaseTag: "PERSIAN",
    ffmpegCode: "fas",
    aliases: ["persisch", "farsi"],
  },
  {
    iso639_1: "ur",
    iso639_2t: "urd",
    iso639_2b: "urd",
    newznabName: "Urdu",
    germanName: "Urdu",
    releaseTag: "URDU",
    ffmpegCode: "urd",
  },
  {
    iso639_1: "bn",
    iso639_2t: "ben",
    iso639_2b: "ben",
    newznabName: "Bengali",
    germanName: "Bengalisch",
    releaseTag: "BENGALI",
    ffmpegCode: "ben",
    aliases: ["bengalisch"],
  },
  {
    iso639_1: "ta",
    iso639_2t: "tam",
    iso639_2b: "tam",
    newznabName: "Tamil",
    germanName: "Tamil",
    releaseTag: "TAMIL",
    ffmpegCode: "tam",
  },
  {
    iso639_1: "te",
    iso639_2t: "tel",
    iso639_2b: "tel",
    newznabName: "Telugu",
    germanName: "Telugu",
    releaseTag: "TELUGU",
    ffmpegCode: "tel",
  },
  {
    iso639_1: "ml",
    iso639_2t: "mal",
    iso639_2b: "mal",
    newznabName: "Malayalam",
    germanName: "Malayalam",
    releaseTag: "MALAYALAM",
    ffmpegCode: "mal",
  },
  {
    iso639_1: "kn",
    iso639_2t: "kan",
    iso639_2b: "kan",
    newznabName: "Kannada",
    germanName: "Kannada",
    releaseTag: "KANNADA",
    ffmpegCode: "kan",
  },
  {
    iso639_1: "mr",
    iso639_2t: "mar",
    iso639_2b: "mar",
    newznabName: "Marathi",
    germanName: "Marathi",
    releaseTag: "MARATHI",
    ffmpegCode: "mar",
  },
  {
    iso639_1: "gu",
    iso639_2t: "guj",
    iso639_2b: "guj",
    newznabName: "Gujarati",
    germanName: "Gujarati",
    releaseTag: "GUJARATI",
    ffmpegCode: "guj",
  },
  {
    iso639_1: "pa",
    iso639_2t: "pan",
    iso639_2b: "pan",
    newznabName: "Punjabi",
    germanName: "Pandschabi",
    releaseTag: "PUNJABI",
    ffmpegCode: "pan",
    aliases: ["pandschabi"],
  },
  {
    iso639_1: "af",
    iso639_2t: "afr",
    iso639_2b: "afr",
    newznabName: "Afrikaans",
    germanName: "Afrikaans",
    releaseTag: "AFRIKAANS",
    ffmpegCode: "afr",
  },
  {
    iso639_1: "sw",
    iso639_2t: "swa",
    iso639_2b: "swa",
    newznabName: "Swahili",
    germanName: "Suaheli",
    releaseTag: "SWAHILI",
    ffmpegCode: "swa",
    aliases: ["suaheli"],
  },
  {
    iso639_1: "sq",
    iso639_2t: "sqi",
    iso639_2b: "alb",
    newznabName: "Albanian",
    germanName: "Albanisch",
    releaseTag: "ALBANIAN",
    ffmpegCode: "sqi",
    aliases: ["albanisch"],
  },
  {
    iso639_1: "mk",
    iso639_2t: "mkd",
    iso639_2b: "mac",
    newznabName: "Macedonian",
    germanName: "Mazedonisch",
    releaseTag: "MACEDONIAN",
    ffmpegCode: "mkd",
    aliases: ["mazedonisch"],
  },
  {
    iso639_1: "bs",
    iso639_2t: "bos",
    iso639_2b: "bos",
    newznabName: "Bosnian",
    germanName: "Bosnisch",
    releaseTag: "BOSNIAN",
    ffmpegCode: "bos",
    aliases: ["bosnisch"],
  },
  {
    iso639_1: "be",
    iso639_2t: "bel",
    iso639_2b: "bel",
    newznabName: "Belarusian",
    germanName: "Belarussisch",
    releaseTag: "BELARUSIAN",
    ffmpegCode: "bel",
    aliases: ["belarussisch", "weissrussisch"],
  },
  {
    iso639_1: "ka",
    iso639_2t: "kat",
    iso639_2b: "geo",
    newznabName: "Georgian",
    germanName: "Georgisch",
    releaseTag: "GEORGIAN",
    ffmpegCode: "kat",
    aliases: ["georgisch"],
  },
  {
    iso639_1: "hy",
    iso639_2t: "hye",
    iso639_2b: "arm",
    newznabName: "Armenian",
    germanName: "Armenisch",
    releaseTag: "ARMENIAN",
    ffmpegCode: "hye",
    aliases: ["armenisch"],
  },
  {
    iso639_1: "az",
    iso639_2t: "aze",
    iso639_2b: "aze",
    newznabName: "Azerbaijani",
    germanName: "Aserbaidschanisch",
    releaseTag: "AZERBAIJANI",
    ffmpegCode: "aze",
    aliases: ["aserbaidschanisch"],
  },
  {
    iso639_1: "kk",
    iso639_2t: "kaz",
    iso639_2b: "kaz",
    newznabName: "Kazakh",
    germanName: "Kasachisch",
    releaseTag: "KAZAKH",
    ffmpegCode: "kaz",
    aliases: ["kasachisch"],
  },
  {
    iso639_1: "uz",
    iso639_2t: "uzb",
    iso639_2b: "uzb",
    newznabName: "Uzbek",
    germanName: "Usbekisch",
    releaseTag: "UZBEK",
    ffmpegCode: "uzb",
    aliases: ["usbekisch"],
  },
  {
    iso639_1: "mn",
    iso639_2t: "mon",
    iso639_2b: "mon",
    newznabName: "Mongolian",
    germanName: "Mongolisch",
    releaseTag: "MONGOLIAN",
    ffmpegCode: "mon",
    aliases: ["mongolisch"],
  },
  {
    iso639_1: "cy",
    iso639_2t: "cym",
    iso639_2b: "wel",
    newznabName: "Welsh",
    germanName: "Walisisch",
    releaseTag: "WELSH",
    ffmpegCode: "cym",
    aliases: ["walisisch"],
  },
  {
    iso639_1: "ga",
    iso639_2t: "gle",
    iso639_2b: "gle",
    newznabName: "Irish",
    germanName: "Irisch",
    releaseTag: "IRISH",
    ffmpegCode: "gle",
    aliases: ["irisch"],
  },
  {
    iso639_1: "gd",
    iso639_2t: "gla",
    iso639_2b: "gla",
    newznabName: "Scottish Gaelic",
    germanName: "Schottisch-Gälisch",
    releaseTag: "GAELIC",
    ffmpegCode: "gla",
    aliases: ["gaelic"],
  },
  {
    iso639_1: "mt",
    iso639_2t: "mlt",
    iso639_2b: "mlt",
    newznabName: "Maltese",
    germanName: "Maltesisch",
    releaseTag: "MALTESE",
    ffmpegCode: "mlt",
    aliases: ["maltesisch"],
  },
  {
    iso639_1: "tl",
    iso639_2t: "tgl",
    iso639_2b: "tgl",
    newznabName: "Tagalog",
    germanName: "Tagalog",
    releaseTag: "TAGALOG",
    ffmpegCode: "tgl",
    aliases: ["filipino", "fil"],
  },
  {
    iso639_1: "multi",
    iso639_2t: "mul",
    iso639_2b: "mul",
    newznabName: "Multi",
    germanName: "Mehrsprachig",
    releaseTag: "MULTi",
    ffmpegCode: "mul",
    aliases: ["multiple", "multilingual"],
  },
  {
    iso639_1: "und",
    iso639_2t: "und",
    iso639_2b: "und",
    newznabName: "Unknown",
    germanName: "Unbekannt",
    releaseTag: null,
    ffmpegCode: "und",
    aliases: ["unknown", "unbekannt", "zxx"],
  },
] as const;

const INDEX = new Map<string, LanguageEntry>();
for (const entry of ALL_LANGUAGES) {
  const keys = [
    entry.iso639_1,
    entry.iso639_2t,
    entry.iso639_2b,
    entry.newznabName,
    entry.germanName,
    ...(entry.releaseTag ? [entry.releaseTag] : []),
    ...(entry.aliases ?? []),
  ];
  for (const key of keys) {
    const normalized = key.trim().toLowerCase();
    if (normalized && !INDEX.has(normalized)) {
      INDEX.set(normalized, entry);
    }
  }
}

export const ALL_RELEASE_LANGUAGE_TAGS: readonly string[] = [
  ...new Set(
    ALL_LANGUAGES.map((entry) => entry.releaseTag).filter(
      (tag): tag is string => typeof tag === "string" && tag.length > 0
    )
  ),
];

/**
 * Resolve any ISO 639-1, ISO 639-2/B, ISO 639-2/T, BCP-47 (`de-DE`, `de_AT`, `zh-Hans`),
 * Newznab/Arr name, German UI name, or release tag to its canonical LanguageEntry.
 */
export function lookupLanguage(input: unknown): LanguageEntry | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  const lowered = trimmed.replaceAll("_", "-").toLowerCase();
  const direct = INDEX.get(lowered);
  if (direct) return direct;
  // Strip BCP-47 region/script subtags (e.g. `de-de`, `fr-ch`, `zh-hans-cn`) to base subtag.
  const primary = lowered.split("-")[0];
  if (primary && primary !== lowered) {
    return INDEX.get(primary) ?? null;
  }
  return null;
}

/** Normalize any recognized language to ISO 639-1 (`de`, `en`, `fr`, `multi`); `und` returns null. */
export function normalizeLanguageIso639_1(input: unknown): string | null {
  const entry = lookupLanguage(input);
  if (!entry || entry.iso639_1 === "und") return null;
  return entry.iso639_1;
}

/** Normalize any recognized language to ISO 639-2/T (`deu`, `eng`, `fra`, `mul`); `und` returns null. */
export function normalizeLanguageIso639_2(input: unknown): string | null {
  const entry = lookupLanguage(input);
  if (!entry || entry.iso639_1 === "und") return null;
  return entry.iso639_2t;
}

/** English Newznab / Sonarr / Radarr language name (e.g. `German`, `English`); returns null for `und`/unknown. */
export function languageNewznabName(input: unknown): string | null {
  const entry = lookupLanguage(input);
  if (!entry || entry.iso639_1 === "und") return null;
  return entry.newznabName;
}

/** Standardized release-title language tag (e.g. `GERMAN`, `ENGLISH`, `MULTi`); returns null for `und`/unknown. */
export function languageReleaseTag(input: unknown): string | null {
  const entry = lookupLanguage(input);
  if (!entry || entry.iso639_1 === "und") return null;
  return entry.releaseTag;
}

/** FFmpeg ISO 639-2/T language metadata code (e.g. `deu`, `eng`); returns null for `und`/unknown. */
export function languageFfmpegCode(input: unknown): string | null {
  const entry = lookupLanguage(input);
  if (!entry || entry.iso639_1 === "und") return null;
  return entry.ffmpegCode;
}

/** True iff `input` explicitly identifies German (`de`, `deu`, `ger`, `de-DE`, `German`, `Deutsch`). */
export function isGermanLanguage(input: unknown): boolean {
  return lookupLanguage(input)?.iso639_1 === "de";
}
