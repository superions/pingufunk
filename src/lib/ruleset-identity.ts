import type { ApiResultItem, TvdbData } from "@/types";

function normalize(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("de-DE").replace(/\s+/g, " ").trim();
}

/** Generic ARTE topics describe a catalogue, not the series of a video. */
export function isSharedSeriesTopic(topic: string): boolean {
  return /^(?:fernsehfilme und serien\s*[-–]\s*serien|serien|arte\s*[-–]?\s*serien)$/.test(
    normalize(topic)
  );
}

/**
 * German public-broadcaster documentary anthology topics (`5080` TV > Documentary).
 * Kept separate from `isSharedSeriesTopic` so documentary anthologies like `ZDFinfo Doku`
 * never leak title-prefix matches into unrelated fiction series such as `Tatort`.
 */
const DOCUMENTARY_ANTHOLOGY_TOPIC_PATTERN =
  /^(?:zdfinfo\s+doku|terra\s+x(?:\b.*)?|arte\s+reportage|37\s+grad|ndr\s+story|ard\s+story|zdfzeit|die\s+story(?:\s+im\s+ersten)?|wdr\s+doku|swr\s+doku|br\s+story|die\s+nordreportage|die\s+nordstory)$/;

export function isDocumentaryTopic(topic: string): boolean {
  return DOCUMENTARY_ANTHOLOGY_TOPIC_PATTERN.test(normalize(topic));
}

/** Require an authoritative name/alias at the title boundary for shared topics. */
export function hasSharedTopicSeriesEvidence(item: ApiResultItem, show: TvdbData): boolean {
  if (!isSharedSeriesTopic(item.topic)) return true;
  const title = normalize(item.title);
  return [show.name, show.germanName, ...show.aliases.map((alias) => alias.name)].some((name) => {
    if (!name) return false;
    const normalized = normalize(name);
    if (normalized.length < 3 || !title.startsWith(normalized)) return false;
    const suffix = title.slice(normalized.length);
    return (
      suffix === "" ||
      /^(?:\s*[:(\-–]|\s+(?:staffel|folge|episode)\b|\s+s\d+(?:e\d+|\/e\d+|\b))/.test(suffix)
    );
  });
}
