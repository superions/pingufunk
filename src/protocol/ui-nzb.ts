import { createHash } from "node:crypto";
import {
  EpisodeType,
  type ApiResultItem,
  type UiNzbDownloads,
  type TvdbEpisode,
  type MatchedEpisodeInfo,
} from "@/types";
import { buildReleaseJobSpec, serializeJobSpec } from "@/lib/job-spec";
import { mediaSourceIdentity } from "@/sources/enrichment-store";
import { selectRenditions, itemForRendition, renditionSelector } from "@/lib/rendition-quality";
import { estimateReleaseSizeBytes } from "@/protocol/newznab/serializer";
import { generateFakeNzb, parseNzbContent } from "@/protocol/nzb-release";
import { formatTitle, generateTitle } from "@/matching/release-title";

/** Canonical enqueue payload, not NZB transport timestamps. */
export function uiNzbFingerprints(downloads: UiNzbDownloads): UiNzbDownloads {
  return Object.fromEntries(
    Object.entries(downloads).map(([quality, body]) => {
      const release = parseNzbContent(body);
      if (!release) throw new Error("Invalid server-authored NZB");
      return [
        quality,
        createHash("sha256")
          .update(
            JSON.stringify([
              1,
              release.url,
              release.title,
              release.mediaExpectations === undefined
                ? null
                : serializeJobSpec(release.mediaExpectations),
            ])
          )
          .digest("hex"),
      ];
    })
  );
}

/** Opaque server-authored releases emitting flat job_spec_v1. */
export function createUiNzbDownloads(
  item: ApiResultItem,
  episode?: Pick<TvdbEpisode, "runtime">,
  match?: MatchedEpisodeInfo
): UiNzbDownloads {
  const title = `${item.topic} - ${item.title}`.replace(/[<>:"/\\|?*]/g, "_");
  const downloads: UiNzbDownloads = {};
  for (const rendition of selectRenditions(item, "all")) {
    const { url } = rendition;
    const key = renditionSelector(rendition);
    if (downloads[key]) continue;
    const selected = itemForRendition(item, rendition);
    const identity = mediaSourceIdentity(
      url,
      "sourceRef" in rendition ? rendition.sourceRef : undefined
    );
    const metadataDurationSeconds = match?.pairedEpisodes
      ? match.pairedEpisodes.reduce((sum, ep) => sum + (ep.runtime ?? 0) * 60, 0)
      : episode?.runtime
        ? episode.runtime * 60
        : undefined;
    const sizeBytes = estimateReleaseSizeBytes(selected, rendition.quality, rendition.multiplier);
    downloads[key] = generateFakeNzb({
      title: match?.mediathekProgramme
        ? formatTitle(
            generateTitle({ ...match, item: selected }, rendition.quality, EpisodeType.Standard)
          )
        : title,
      url,
      ...(sizeBytes > 0 ? { sizeBytes } : {}),
      mediaExpectations: buildReleaseJobSpec(
        selected.sourceAudioEvidence && selected.sourceAudioEvidence.mediaIdentity !== identity
          ? { ...selected, sourceAudioEvidence: undefined, audioLanguage: undefined }
          : selected,
        url,
        {
          renditionIdentity: identity,
          ...(match?.mediathekProgramme ? { programmeBinding: match.mediathekProgramme } : {}),
          ...(metadataDurationSeconds ? { metadataDurationSeconds } : {}),
        }
      ),
    });
  }
  return downloads;
}
