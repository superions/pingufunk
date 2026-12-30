import { sourceEpoch } from "@/lib/content-dates";
import { buildReleaseJobSpec } from "@/lib/job-spec";
import type { LanguageEditionOptions } from "@/lib/language-editions";
import { languageNewznabName } from "@/lib/languages";
import { resolveMediaCategories } from "@/lib/newznab-taxonomy";
import {
  itemForRendition,
  selectRenditions,
  type QualityPreference,
} from "@/lib/rendition-quality";
import { isDocumentaryTopic } from "@/lib/ruleset-identity";
import {
  applyLanguageEdition,
  buildReleaseGuid,
  formatTitle,
  parseEpisodeFromTitle,
  renditionSuffix,
  resolveItemMediaCodecs,
  withoutSourceResolution,
} from "@/matching/release-title";
import { normalizeMatchText } from "@/matching/title-normalize";
import type { NzbReleaseDetails } from "@/protocol/nzb-release";
import { mediaSourceIdentity } from "@/sources/enrichment-store";
import type { ApiResultItem, NewznabAttribute, NewznabItem } from "@/types";
import { buildCommonAttributes, createLazyEnclosure, estimateReleaseSizeBytes } from "./serializer";

/**
 * Derive RSS `pubDate` from original broadcast instant (`contentDates.broadcastAt`) when known,
 * falling back to `filmlisteTimestamp` so full-sync refreshes never collapse RSS chronological order.
 */
export function resolveReleasePubDate(item: ApiResultItem): string {
  const epoch = sourceEpoch(item.contentDates?.broadcastAt) ?? sourceEpoch(item.filmlisteTimestamp);
  return new Date((epoch ?? 0) * 1000).toUTCString();
}

export function resolveDetailsCodecMetadata(
  item: ApiResultItem,
  quality: string
): Pick<NzbReleaseDetails, "resolution" | "video" | "audio"> {
  if (quality === "UNKNOWN") return {};
  const isYoutube = item.sourceProviderId === "youtube" || item.sourceRef !== undefined;
  const { videoCodec, audioCodec } = resolveItemMediaCodecs(item);
  return {
    resolution: quality,
    ...(videoCodec || !isYoutube ? { video: videoCodec ?? "h264" } : {}),
    ...(audioCodec || !isYoutube ? { audio: audioCodec ?? "aac" } : {}),
  };
}

/** Avoid redundant `Topic.Topic.Subtitle` prefixes when the item title already begins with its topic. */
function joinTopicAndTitle(topic: string, title: string): string {
  const trimmedTopic = topic.trim();
  const trimmedTitle = title.trim();
  if (!trimmedTopic) return trimmedTitle;
  if (!trimmedTitle) return trimmedTopic;
  const normTopic = normalizeMatchText(trimmedTopic);
  const normTitle = normalizeMatchText(trimmedTitle);
  if (
    normTitle === normTopic ||
    (normTopic.length > 0 &&
      normTitle.startsWith(normTopic) &&
      /^[\s:(\-–—|.]/.test(normTitle.slice(normTopic.length)))
  ) {
    return trimmedTitle;
  }
  return `${trimmedTopic}.${trimmedTitle}`;
}

function createGenericRssItem(
  item: ApiResultItem,
  quality: string,
  sizeMultiplier: number,
  category: string,
  categoryValues: string[],
  url: string,
  candidateKind: "movie" | "tv" | undefined,
  qualityIdentity: string,
  editionOptions?: LanguageEditionOptions
): NewznabItem {
  const adjustedSize = estimateReleaseSizeBytes(item, quality, sizeMultiplier);
  const parsed = parseEpisodeFromTitle(item.title);
  const topic = withoutSourceResolution(item.topic);
  const title = withoutSourceResolution(item.title);
  const { videoCodec, audioReleaseTag } = resolveItemMediaCodecs(item);
  const suffix = renditionSuffix(quality, videoCodec, audioReleaseTag);
  let rawTitle: string;

  if (candidateKind) {
    rawTitle = `${joinTopicAndTitle(topic, title)}.${suffix}`;
  } else if (parsed.episodes.length > 0) {
    const seasonPart =
      parsed.season === null ? "" : `S${parsed.season.toString().padStart(2, "0")}`;
    const episodePart = parsed.episodes
      .map((episode) => `E${episode.toString().padStart(2, "0")}`)
      .join("");
    const baseSegment = parsed.episodeName
      ? `${topic}.${seasonPart}${episodePart}.${withoutSourceResolution(parsed.episodeName)}`
      : `${topic}.${seasonPart}${episodePart}`;
    rawTitle = `${baseSegment}.${suffix}`;
  } else {
    rawTitle = `${joinTopicAndTitle(topic, title)}.${suffix}`;
  }

  const formattedTitle = formatTitle(applyLanguageEdition(rawTitle, item, editionOptions));
  const expectations = buildReleaseJobSpec(item, url, {
    renditionIdentity: mediaSourceIdentity(
      url,
      item.sourceRef && "selection" in item.sourceRef ? item.sourceRef : undefined
    ),
  });
  const languageName = languageNewznabName(item.audioLanguage) ?? undefined;
  const guid = buildReleaseGuid(
    item,
    qualityIdentity,
    url,
    candidateKind
      ? `candidate:${candidateKind}`
      : `generic:${parsed.season ?? ""}:${parsed.episodes.join("-")}`
  );
  const pubDate = resolveReleasePubDate(item);

  const attributes: NewznabAttribute[] = buildCommonAttributes({
    categoryValues,
    sizeBytes: adjustedSize,
    guid,
    pubDate,
    quality,
    item,
  });

  const seasonAttr =
    !candidateKind && parsed.episodes.length > 0 && parsed.season !== null
      ? parsed.season.toString().padStart(2, "0")
      : undefined;
  const episodeAttr =
    !candidateKind && parsed.episodes.length > 0
      ? parsed.episodes[0].toString().padStart(2, "0")
      : undefined;

  if (seasonAttr) attributes.push({ name: "season", value: seasonAttr });
  if (episodeAttr) attributes.push({ name: "episode", value: episodeAttr });

  const details: NzbReleaseDetails = {
    guid,
    pubDate,
    ...(item.url_website ? { comments: item.url_website } : {}),
    ...(seasonAttr ? { season: seasonAttr } : {}),
    ...(episodeAttr ? { episode: episodeAttr } : {}),
    ...resolveDetailsCodecMetadata(item, quality),
  };

  return {
    title: formattedTitle,
    guid: {
      isPermaLink: false,
      value: guid,
    },
    link: url,
    comments: item.url_website,
    pubDate,
    category,
    description: item.description,
    enclosure: createLazyEnclosure(
      {
        title: formattedTitle,
        url,
        mediaExpectations: expectations,
        category,
        ...(languageName ? { language: languageName } : {}),
        ...(adjustedSize > 0 ? { sizeBytes: adjustedSize } : {}),
        details,
      },
      adjustedSize
    ),
    attributes,
  };
}

export function generateGenericRssItems(
  item: ApiResultItem,
  qualityPreference: QualityPreference = "all",
  candidateKind?: "movie" | "tv",
  editionOptions?: LanguageEditionOptions
): NewznabItem[] {
  const items: NewznabItem[] = [];
  const kind = candidateKind === "movie" ? "movie" : "tv";

  for (const rendition of selectRenditions(item, qualityPreference)) {
    const resolved = resolveMediaCategories({
      kind,
      quality: rendition.quality,
      isDocumentary: kind === "tv" && isDocumentaryTopic(item.topic),
      isX265: item.sourceMediaCodecs?.videoCodec === "hevc",
    });
    items.push(
      createGenericRssItem(
        itemForRendition(item, rendition),
        rendition.quality,
        rendition.multiplier,
        resolved.category,
        resolved.categoryIds,
        rendition.url,
        candidateKind,
        rendition.identity,
        editionOptions
      )
    );
  }
  return items;
}
