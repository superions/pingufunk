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
  type ClassifyLanguageEditionOptions,
} from "@/lib/language-editions";

export function formatTitle(title: string): string {
  let formatted = title
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .replace(/Ä/g, "Ae")
    .replace(/Ö/g, "Oe")
    .replace(/Ü/g, "Ue");

  formatted = formatted.replace(/&/g, "and");
  formatted = formatted.replace(/[/:;,""''@#?$%^*+=!|<>,()]/g, "");
  formatted = formatted.replace(/\s+/g, ".").replace(/\.\./g, ".");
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

export type ReleaseVideoCodec = "h264" | "vp9" | "av1";
export type ReleaseAudioCodec = "aac" | "opus";

function codecReleaseTag(codec?: ReleaseVideoCodec): string {
  switch (codec) {
    case "vp9":
      return "VP9";
    case "av1":
      return "AV1";
    default:
      return "h264";
  }
}

function audioCodecReleaseTag(codec?: ReleaseAudioCodec): string | null {
  switch (codec) {
    case "opus":
      return "Opus";
    case "aac":
      return "AAC";
    default:
      return null;
  }
}

/** Arr assumes SD for WEB without a resolution; unknown must not publish that hint. */
export function renditionSuffix(
  quality: string,
  codec?: ReleaseVideoCodec,
  audioCodec?: ReleaseAudioCodec
): string {
  const audioTag = audioCodecReleaseTag(audioCodec);
  const audioPart = audioTag ? `.${audioTag}` : "";
  return `${quality}${quality === "UNKNOWN" ? "" : ".WEB"}${audioPart}.${codecReleaseTag(codec)}-MEDiATHEK`;
}

const SOURCE_LANGUAGE_TAG_PATTERN = new RegExp(
  `(^|[.\\s_-])(?:${ALL_RELEASE_LANGUAGE_TAGS.map((tag) => tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?=$|[.\\s_-])`,
  "g"
);

/** Add edition claims only after source evidence was classified, before RSS/NZB titles share it. */
export function applyLanguageEdition(
  title: string,
  item: ApiResultItem,
  options?: ClassifyLanguageEditionOptions
): string {
  const withoutSourceClaims = title
    .replace(SOURCE_LANGUAGE_TAG_PATTERN, "$1")
    .replace(/\b(?:originalversion|originalfassung|originalton|ov|omu|omdu)\b/gi, "")
    .replace(/\b(?:deutsche[nrs]?|german)\s+untertitel\b|\buntertitel\s+(?:auf\s+)?deutsch\b/gi, "")
    .replace(/österreichische\s+gebärdensprache/gi, "")
    .replace(
      /(?:\(\s*(?:ÖGS|OEGS|DGS)\s*\)|\[\s*(?:ÖGS|OEGS|DGS)\s*\]|\{\s*(?:ÖGS|OEGS|DGS)\s*\})/gi,
      ""
    )
    .replace(/(^|[\s([{._-])(?:ÖGS|OEGS|DGS)(?=$|[\s)\]},._:-])/gi, "$1")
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
  releaseIdentity: string,
  options?: ClassifyLanguageEditionOptions
): string {
  const edition = classifyLanguageEdition(item, options);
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
  options?: ClassifyLanguageEditionOptions
): string {
  const episode = info.episode;
  const showName = withoutSourceResolution(info.releaseShowName ?? info.showName);
  const episodeTitle = info.pairedEpisodes
    ? parseEpisodeFromTitle(info.item.title).episodeName
    : isPlaceholderEpisodeTitle(episode.name, episode.episodeNumber)
      ? parseEpisodeFromTitle(info.item.title).episodeName || episode.name
      : episode.name;

  const codec =
    info.item.sourceRef && "selection" in info.item.sourceRef
      ? info.item.sourceRef.selection.vcodec
      : undefined;
  const audioCodec =
    info.item.sourceRef && "selection" in info.item.sourceRef
      ? info.item.sourceRef.selection.acodec
      : undefined;
  if (episodeType === "daily" && !info.pairedEpisodes && episode.aired) {
    const aired = new Date(episode.aired);
    if (!Number.isNaN(aired.getTime())) {
      const dateStr = aired.toISOString().split("T")[0];
      return applyLanguageEdition(
        `${showName}.${dateStr}.${withoutSourceResolution(episodeTitle)}.${renditionSuffix(quality, codec, audioCodec)}`,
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
      )}.${withoutSourceResolution(episodeTitle)}.${renditionSuffix(quality, codec, audioCodec)}`,
    info.item,
    options
  ).replace(/ /g, ".");
}

export function generateMovieTitle(
  movieData: TmdbMovieData,
  quality: string,
  codec?: ReleaseVideoCodec,
  audioCodec?: ReleaseAudioCodec
): string {
  const year =
    movieData.productionYear ?? (movieData.releaseDate ? movieData.releaseDate.split("-")[0] : "");
  const title = withoutSourceResolution(movieData.germanTitle || movieData.title);
  const yearPart = year ? `.${year}` : "";

  return `${title}${yearPart}.${renditionSuffix(quality, codec, audioCodec)}`.replace(/ /g, ".");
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
    ...title.matchAll(
      /\(?\bS(\d+)(?:\s*\/\s*|\s*-\s*|\s+)?E(\d+(?:(?:(?:\s*\/\s*|\s+[-–]\s*|\s+)E|\/?E|[-–]\/?E?)\d+)*)\b\)?/gi
    ),
  ];
  if (coordinates.length > 1) return { season: null, episodes: [], episodeName: title };
  const sPattern = coordinates[0];
  if (sPattern) {
    expression = sPattern;
    season = parseInt(sPattern[1], 10);
    const parts = [
      ...sPattern[2].matchAll(/(^|(?:\s*\/\s*|\s+[-–]\s*|\s+)E|\/?E|[-–]\/?E?)(\d+)/gi),
    ];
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

  // `1x02`, `01x02`, `1x02-03` / `1x02x03` notation (require season 1..99, 2-3 digit episode
  // token, and trailing word boundary so hex `0x10`, ratios `16x9`/`4x3`, `4x100m`, and
  // resolutions `1920x1080` never match).
  if (episodes.length === 0) {
    const xCoordinates = [
      ...title.matchAll(/\(?\b0?([1-9]\d?)x(\d{2,3}(?:(?:[-–]|x)\d{2,3})*)\b\)?/gi),
    ];
    if (xCoordinates.length > 1) return { season: null, episodes: [], episodeName: title };
    const xPattern = xCoordinates[0];
    if (xPattern) {
      expression = xPattern;
      season = parseInt(xPattern[1], 10);
      const parts = [...xPattern[2].matchAll(/(^|[-–]|x)(\d{2,3})/gi)];
      for (const part of parts) {
        const number = Number(part[2]);
        if (!Number.isSafeInteger(number))
          return { season: null, episodes: [], episodeName: title };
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
      episodeName = title.replace(xPattern[0], "").trim();
    }
  }

  if (episodes.length === 0) {
    const seasonEpisodePattern = title.match(
      /\b(?:Staffel|Season|Saison|Temporada|Stagione)\s+(\d+)(?:\s*\((\d+)\s*\/\s*\d+\)|[\s,:-]+(?:Folge|Episode|E)\s*(\d+(?:E\d+)*))/i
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
      /\b(?:Folge|Episode)\s+(\d+(?:E\d+)*)(?:\s*:\s*(.+?))?(?:\s*\(|$)/i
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
    const fracPattern = title.match(/\((\d+)\/(\d+)\)/);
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
      /\bS\d+(?:(?:\s*\/\s*|\s*-\s*|\s+)?E\d+)?\b/i.test(rest) ||
      /\b0?[1-9]\d?x\d{2,3}\b/i.test(rest) ||
      extraMarkers.some(
        (marker) =>
          episodes.length !== 1 ||
          Number(marker[1]) !== episodes[0] ||
          /^[\s)]*(?:\/|[-–]|,|&|\+)\s*(?:E|Folge|Episode)?\s*\d/i.test(
            rest.slice(marker.index! + marker[0].length)
          )
      );
    const extraFraction = /\(\s*\d+\s*\/\s*\d+\s*\)/.test(rest);
    const conflictingSeason =
      season !== null &&
      [...rest.matchAll(/\b(?:Staffel|Season|Saison|Temporada|Stagione)\s+(\d+)/gi)].some(
        (match) => Number(match[1]) !== season
      );
    if (incomplete || extraEpisode || extraFraction || conflictingSeason)
      return { season: null, episodes: [], episodeName: title };
  }

  episodeName = episodeName
    .replace(/\(Audiodeskription\)/gi, "")
    .replace(/\(mit Untertitel\)/gi, "")
    .replace(/\(Originalversion\)/gi, "")
    .replace(/\s*\|\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  episodeName = episodeName.replace(/^[:\-–\s]+|[:\-–\s]+$/g, "").trim();

  return { season, episodes, episodeName };
}
