import { createHash } from "node:crypto";
import { isPlaceholderEpisodeTitle } from "@/lib/episode-title";
import { matchedEpisodeScope } from "@/lib/episode-scope";
import { ALL_RELEASE_LANGUAGE_TAGS } from "@/lib/languages";
import type {
  ApiResultItem,
  EpisodeType,
  MatchedEpisodeInfo,
  TmdbMovieData,
  TvdbEpisode,
} from "@/types";
import {
  classifyLanguageEdition,
  getLanguageSourceIdentity,
  stableUrlIdentity,
  type LanguageEditionOptions,
} from "@/lib/language-editions";
import type { SourceMediaCodecs } from "@/types/source-media";

export function formatTitle(title: string): string {
  let formatted = title
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .replace(/Ä/g, "Ae")
    .replace(/Ö/g, "Oe")
    .replace(/Ü/g, "Ue");

  // Preserve German/English "&" cleanly separated as ".&." instead of mangling into "and" or gluing words.
  formatted = formatted.replace(/\s*&\s*/g, " & ").replace(/[–—]/g, "-");
  // Strip ASCII and typographic quotation marks/punctuation cleanly.
  formatted = formatted.replace(/[/:;,"'„“”‘’‚«»@#?$%^*+=!|<>,()]/g, "");
  formatted = formatted
    .replace(/\s+/g, ".")
    .replace(/\.{2,}/g, ".")
    .replace(/^\.+|\.+$/g, "");
  return formatted;
}

export function getPaddedSeason(episode: TvdbEpisode): string {
  return episode.seasonNumber.toString().padStart(2, "0");
}

export function getPaddedEpisode(episode: TvdbEpisode): string {
  return episode.episodeNumber.toString().padStart(2, "0");
}

/** Source names may contain scene-like resolution claims; only the rendition owner adds one. */
export function withoutSourceResolution(value: string): string {
  return value
    .replace(/_/g, ".")
    .replace(
      /\b(?:360|480|540|576|720|960|1080|1440|2160)[pi]\b|\b\d{3,5}x\d{3,5}\b|\b(?:FHD|UHD|4K)\b/gi,
      ""
    )
    .replace(/\.{2,}/g, ".");
}

export type ReleaseVideoCodec = "h264" | "hevc" | "vp9" | "av1";

function codecReleaseTag(codec?: ReleaseVideoCodec): string {
  switch (codec) {
    case "hevc":
      return "HEVC";
    case "vp9":
      return "VP9";
    case "av1":
      return "AV1";
    default:
      return "h264";
  }
}

/** Resolve proven video/audio codec & channel metadata from explicit hooks, tracks, or YouTube selection. */
export function resolveItemMediaCodecs(item: ApiResultItem): {
  videoCodec: ReleaseVideoCodec | undefined;
  audioCodec: SourceMediaCodecs["audioCodec"];
  audioChannels: SourceMediaCodecs["audioChannels"];
  audioReleaseTag: string | undefined;
} {
  const explicit = item.sourceMediaCodecs;
  const ytSelection =
    item.sourceRef && "selection" in item.sourceRef ? item.sourceRef.selection : undefined;
  const primaryTrack = item.sourceAudioTracks?.find(
    (track) => track.kind === "standard" || track.kind === "original"
  );
  const surroundTrack = item.sourceAudioTracks?.find(
    (track) =>
      (track.kind === "standard" || track.kind === "original") &&
      typeof track.channels === "number" &&
      track.channels >= 6
  );
  const trackChannels: SourceMediaCodecs["audioChannels"] | undefined = surroundTrack?.channels
    ? surroundTrack.channels >= 8
      ? "7.1"
      : "5.1"
    : primaryTrack?.channels && primaryTrack.channels >= 6
      ? primaryTrack.channels >= 8
        ? "7.1"
        : "5.1"
      : undefined;

  const videoCodec = explicit?.videoCodec ?? ytSelection?.vcodec;
  const audioChannels = explicit?.audioChannels ?? trackChannels;
  const audioCodec =
    explicit?.audioCodec ??
    surroundTrack?.codec ??
    primaryTrack?.codec ??
    ytSelection?.acodec ??
    (audioChannels === "5.1" || audioChannels === "7.1" ? "ac3" : undefined);

  let audioReleaseTag: string | undefined;
  if (audioCodec === "eac3") {
    audioReleaseTag =
      audioChannels === "5.1" || audioChannels === "7.1" ? `DDP${audioChannels}` : "EAC3";
  } else if (audioCodec === "ac3") {
    audioReleaseTag =
      audioChannels === "5.1" || audioChannels === "7.1" ? `DD${audioChannels}` : "DD";
  } else if (audioCodec === "aac" && (audioChannels === "5.1" || audioChannels === "7.1")) {
    audioReleaseTag = `AAC${audioChannels}`;
  }
  return { videoCodec, audioCodec, audioChannels, audioReleaseTag };
}

/** Arr assumes SD for WEB without a resolution; unknown must not publish that hint. */
export function renditionSuffix(
  quality: string,
  codec?: ReleaseVideoCodec,
  audioReleaseTag?: string
): string {
  const webPart = quality === "UNKNOWN" ? "" : ".WEB";
  const audioPart = audioReleaseTag ? `.${audioReleaseTag}` : "";
  return `${quality}${webPart}${audioPart}.${codecReleaseTag(codec)}-MEDiATHEK`;
}

const SOURCE_LANGUAGE_TAG_PATTERN = new RegExp(
  `(^|[.\\s_-])(?:${ALL_RELEASE_LANGUAGE_TAGS.map((tag) => tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?=$|[.\\s_-])`,
  "g"
);

/** Add edition claims only after source evidence was classified, before RSS/NZB titles share it. */
export function applyLanguageEdition(
  title: string,
  item: ApiResultItem,
  options?: LanguageEditionOptions
): string {
  const withoutSourceClaims = title
    .replace(SOURCE_LANGUAGE_TAG_PATTERN, "$1")
    .replace(/\b(?:originalversion|originalfassung|originalton|ov|omu|omdu)\b/gi, "")
    .replace(/\b(?:deutsche[nrs]?|german)\s+untertitel\b|\buntertitel\s+(?:auf\s+)?deutsch\b/gi, "")
    .replace(/(?:österreichische|deutschschweizer)\s+gebärdensprache/gi, "")
    .replace(
      /(?:\(\s*(?:ÖGS|OEGS|DGS|DSGS)\s*\)|\[\s*(?:ÖGS|OEGS|DGS|DSGS)\s*\]|\{\s*(?:ÖGS|OEGS|DGS|DSGS)\s*\})/gi,
      ""
    )
    .replace(/(^|[\s([{._-])(?:ÖGS|OEGS|DGS|DSGS)(?=$|[\s)\]},._:-])/gi, "$1")
    .replace(
      /\b(?:audiodeskription|hörfassung|hoerfassung|gebärdensprache|klare\s+sprache)\b/gi,
      ""
    )
    .replace(/\.{2,}/g, ".")
    .replace(/(^[.\s]+|[.\s]+$)/g, "");
  const tokens = classifyLanguageEdition(item, options).titleTokens;
  if (tokens.length === 0) return withoutSourceClaims;

  const editionSuffix = `.${tokens.join(".")}`;
  const withEdition = withoutSourceClaims.replace(
    /\.(?=(?:480p|576p|720p|1080p|2160p|UNKNOWN)\.)/i,
    `${editionSuffix}.`
  );
  return withEdition.replace(/\.{2,}/g, ".");
}

/** Keep GUID identity stable while separating quality, actual edition, and source rendition. */
export function buildReleaseGuid(
  item: ApiResultItem,
  quality: string,
  renditionUrl: string,
  releaseIdentity: string
): string {
  const edition = classifyLanguageEdition(item);
  const identity = JSON.stringify([
    getLanguageSourceIdentity(item),
    item.releaseVariantKey ?? edition.variantKey,
    quality,
    stableUrlIdentity(renditionUrl),
    releaseIdentity,
  ]);
  const fingerprint = createHash("sha256").update(identity).digest("hex").slice(0, 20);
  if (item.sourceRef)
    return `pingufunk:youtube:${item.sourceRef.videoId}:${quality}:${fingerprint}`;
  const permalink = stableUrlIdentity(item.url_website || item.url_video);
  return `${permalink}#${quality}-${fingerprint}`;
}

export function generateTitle(
  info: MatchedEpisodeInfo,
  quality: string,
  episodeType: EpisodeType,
  options?: LanguageEditionOptions
): string {
  const episode = info.episode;
  const showName = withoutSourceResolution(info.releaseShowName ?? info.showName);
  const episodeTitle = info.pairedEpisodes
    ? parseEpisodeFromTitle(info.item.title).episodeName
    : isPlaceholderEpisodeTitle(episode.name, episode.episodeNumber)
      ? parseEpisodeFromTitle(info.item.title).episodeName || episode.name
      : episode.name;

  const { videoCodec, audioReleaseTag } = resolveItemMediaCodecs(info.item);
  if (episodeType === "daily" && !info.pairedEpisodes && episode.aired !== null) {
    const aired = new Date(episode.aired);
    if (!Number.isNaN(aired.getTime())) {
      const dateStr = aired.toISOString().split("T")[0];
      return applyLanguageEdition(
        `${showName}.${dateStr}.${withoutSourceResolution(episodeTitle)}.${renditionSuffix(quality, videoCodec, audioReleaseTag)}`,
        info.item,
        options
      ).replace(/ /g, ".");
    }
  }

  return applyLanguageEdition(
    `${showName}.S${getPaddedSeason(episode)}${matchedEpisodeScope(info)
      .map((part) => `E${getPaddedEpisode(part)}`)
      .join(
        ""
      )}.${withoutSourceResolution(episodeTitle)}.${renditionSuffix(quality, videoCodec, audioReleaseTag)}`,
    info.item,
    options
  ).replace(/ /g, ".");
}

export function generateMovieTitle(
  movieData: TmdbMovieData,
  quality: string,
  codec?: ReleaseVideoCodec,
  audioReleaseTag?: string
): string {
  const year =
    movieData.productionYear ?? (movieData.releaseDate ? movieData.releaseDate.split("-")[0] : "");
  const title = withoutSourceResolution(movieData.germanTitle || movieData.title);
  const yearPart = year ? `.${year}` : "";

  return `${title}${yearPart}.${renditionSuffix(quality, codec, audioReleaseTag)}`.replace(
    / /g,
    "."
  );
}

/**
 * Parse source-backed episode coordinates from Mediathek titles.
 * An episode-only number or fraction does not establish a season.
 */
export function parseEpisodeFromTitle(title: string): {
  season: number | null;
  episodes: number[];
  episodeName: string;
} {
  let season: number | null = null;
  let episodes: number[] = [];
  let episodeName = title;
  let expression: RegExpMatchArray | undefined;

  const coordinates = [
    ...title.matchAll(/\(?\bS(\d+)\s*\/?\s*E(\d+(?:(?:\s*\/?\s*E|\s*[-–]\s*\/?E?)\d+)*)\)?/gi),
  ];
  if (coordinates.length > 1) return { season: null, episodes: [], episodeName: title };
  const sPattern = coordinates[0];
  if (sPattern) {
    expression = sPattern;
    season = parseInt(sPattern[1], 10);
    const parts = [...sPattern[2].matchAll(/(^|\s*\/?\s*E|\s*[-–]\s*\/?E?)(\d+)/gi)];
    for (const part of parts) {
      const number = Number(part[2]);
      if (!Number.isSafeInteger(number)) return { season: null, episodes: [], episodeName: title };
      if (/[-–]/.test(part[1])) {
        const previous = episodes.at(-1)!;
        if (number <= previous || number - previous > 1000)
          return { season: null, episodes: [], episodeName: title };
        for (let episode = previous + 1; episode <= number; episode++) episodes.push(episode);
      } else episodes.push(number);
    }
    const namedSeasons = [
      ...title.matchAll(/\b(?:Staffel|Season|Saison|Temporada|Stagione)\s+(\d+)/gi),
    ];
    if (namedSeasons.some((match) => Number(match[1]) !== season))
      return { season: null, episodes: [], episodeName: title };
    episodeName = title.replace(sPattern[0], "").trim();
  }

  if (episodes.length === 0) {
    const xCoords = [...title.matchAll(/\(?\b(\d{1,2})x(\d{2,3})(?:[-–](\d{2,3}))?\b\)?/gi)];
    if (xCoords.length > 1) return { season: null, episodes: [], episodeName: title };
    const xPattern = xCoords[0];
    if (xPattern) {
      const parsedSeason = parseInt(xPattern[1], 10);
      const startEp = parseInt(xPattern[2], 10);
      const endEp = xPattern[3] ? parseInt(xPattern[3], 10) : startEp;
      if (startEp >= 1 && endEp >= startEp && endEp - startEp <= 100) {
        expression = xPattern;
        season = parsedSeason;
        for (let ep = startEp; ep <= endEp; ep++) episodes.push(ep);
        episodeName = title.replace(xPattern[0], "").trim();
      }
    }
  }

  if (episodes.length === 0) {
    const seasonEpisodePattern = title.match(
      /\b(?:Staffel|Season|Saison|Temporada|Stagione)\s+(\d+)(?:\s*\(\s*(\d+)\s*\/\s*\d+\s*\)|[\s,:-]+(?:Folge|Episode|E)\s*(\d+(?:E\d+)*))/i
    );
    if (seasonEpisodePattern) {
      expression = seasonEpisodePattern;
      season = parseInt(seasonEpisodePattern[1], 10);
      const episodeSequence = seasonEpisodePattern[2] ?? seasonEpisodePattern[3];
      episodes = episodeSequence.split(/E/i).map((value) => parseInt(value, 10));
      episodeName = title.replace(seasonEpisodePattern[0], "").trim();
    }
  }

  if (episodes.length === 0) {
    const folgePattern = title.match(
      /\b(?:Folge|Episode)\s+(\d+(?:E\d+)*)(?:\s*:\s*(.+?))?(?=\s*\(|$)/i
    );
    if (folgePattern) {
      expression = folgePattern;
      episodes = folgePattern[1].split(/E/i).map((value) => parseInt(value, 10));
      if (folgePattern[2]) {
        episodeName = folgePattern[2].trim();
      } else {
        episodeName = title.replace(folgePattern[0], "").trim();
      }
    }
  }

  if (episodes.length === 0) {
    const fracPattern = title.match(/\(\s*(\d+)\s*\/\s*(\d+)\s*\)/);
    if (fracPattern) {
      expression = fracPattern;
      episodes = [parseInt(fracPattern[1], 10)];
      episodeName = title.replace(fracPattern[0], "").trim();
    }
  }

  if (expression) {
    const start = expression.index ?? 0;
    const after = title.slice(start + expression[0].length);
    const rest = title.slice(0, start) + after;
    const incomplete = /^[\s)]*(?:\/|[-–]|,|&|\+)\s*(?:E|Folge|Episode)?\s*\d/i.test(after);
    const extraMarkers = [...rest.matchAll(/\b(?:E|Folge|Episode)\s*(\d+)\b/gi)];
    const extraEpisode =
      /\bS\d+\s*\/?\s*(?:E\d+)?\b/i.test(rest) ||
      extraMarkers.some(
        (marker) =>
          episodes.length !== 1 ||
          Number(marker[1]) !== episodes[0] ||
          /^[\s)]*(?:\/|[-–]|,|&|\+)\s*(?:E|Folge|Episode)?\s*\d/i.test(
            rest.slice(marker.index! + marker[0].length)
          )
      );
    // Permit conflict-free combinations like "Folge 1 (1/6)" where the fraction agrees with episode 1;
    // reject any contradicting fraction like "Folge 1 (2/6)".
    const extraFractions = [...rest.matchAll(/\(\s*(\d+)\s*\/\s*(\d+)\s*\)/g)];
    const extraFraction = extraFractions.some(
      (match) => episodes.length !== 1 || Number(match[1]) !== episodes[0]
    );
    const conflictingSeason =
      season !== null &&
      [...rest.matchAll(/\b(?:Staffel|Season|Saison|Temporada|Stagione)\s+(\d+)/gi)].some(
        (match) => Number(match[1]) !== season
      );
    if (incomplete || extraEpisode || extraFraction || conflictingSeason)
      return { season: null, episodes: [], episodeName: title };
    if (extraFractions.length > 0 && episodes.length === 1) {
      episodeName = episodeName.replace(/\(\s*\d+\s*\/\s*\d+\s*\)/g, "").trim();
    }
  }

  episodeName = episodeName
    .replace(/\bTeil\s+\d{1,3}\s+von\s+\d{1,3}\b/gi, "")
    .replace(/\(Audiodeskription\)/gi, "")
    .replace(/\(mit Untertitel\)/gi, "")
    .replace(/\(Originalversion\)/gi, "")
    .replace(/\s*\|\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  episodeName = episodeName.replace(/^[:\-–\s]+|[:\-–\s]+$/g, "").trim();

  return { season, episodes, episodeName };
}
