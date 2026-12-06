import { RENDITION_SELECTORS, type RenditionSelector } from "@/lib/rendition-selector";
import type { ApiResultItem } from "@/types";
import { isRenditionAllowed } from "@/lib/stream-url";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import { sourceAvailabilityState } from "@/lib/content-dates";
import {
  youtubeSourceReferenceSchema,
  youtubeWatchUrl,
  youtubeRenditionIdentity,
  youtubeSourceIdentitySchema,
  youtubeRenditionFingerprint,
  type YoutubeSourceReference,
} from "@/lib/youtube-source";

export type QualityPreference = "all" | "best" | "1080p" | "720p" | "480p";
export type ResolutionBucket = "2160p" | "1080p" | "720p" | "576p" | "480p" | "UNKNOWN";

/** Standard width/height buckets so widescreen (e.g. 1920x800) and 4:3 HD (1440x1080) are classified cleanly. */
export function resolutionBucket(width: number, height: number): ResolutionBucket {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return "UNKNOWN";
  }
  if (width >= 3800 || height >= 2000) return "2160p";
  if (width >= 1900 || height >= 1000) return "1080p";
  if (width >= 1200 || height >= 680) return "720p";
  if (width >= 900 || height >= 520) return "576p";
  if (width >= 640 || height >= 400) return "480p";
  return "UNKNOWN";
}

export function resolutionRank(quality: string): number {
  switch (quality) {
    case "2160p":
      return 2160;
    case "1080p":
      return 1080;
    case "720p":
      return 720;
    case "576p":
      return 576;
    case "480p":
      return 480;
    default:
      return 0;
  }
}

function rightsPermit(item: ApiResultItem, url: string): boolean {
  if (!url) return false;
  const state = sourceAvailabilityState(item.sourceAvailability, url);
  recordDecision(
    "availability",
    state === "conflicting"
      ? "rights_conflict"
      : state === "expired"
        ? "rights_expired"
        : state === "not_yet"
          ? "rights_not_yet"
          : state === "rights_current"
            ? "rights_current"
            : "rights_unknown",
    state === "conflicting" ? "conflicting" : state === "unknown" ? "missing" : "proven"
  );
  return state === "unknown" || state === "rights_current";
}

/** Remove ineligible selectors before edition dedupe, not just before a button renders. */
export function eligibleRenditionItem(item: ApiResultItem, hlsEnabled: boolean): ApiResultItem {
  return {
    ...item,
    url_video:
      rightsPermit(item, item.url_video) && isRenditionAllowed(item.url_video, hlsEnabled)
        ? item.url_video
        : "",
    url_video_hd:
      rightsPermit(item, item.url_video_hd) && isRenditionAllowed(item.url_video_hd, hlsEnabled)
        ? item.url_video_hd
        : "",
    url_video_low:
      rightsPermit(item, item.url_video_low) && isRenditionAllowed(item.url_video_low, hlsEnabled)
        ? item.url_video_low
        : "",
  };
}

/** Missing, invalid or conflicting evidence never turns a catalogue slot into pixels. */
export function renditionDimensions(item: ApiResultItem, url: string) {
  const matches = item.sourceVideoDimensions?.filter((entry) => entry.url === url) ?? [];
  if (
    !matches.length ||
    matches.some(
      (entry) =>
        !Number.isSafeInteger(entry.width) ||
        !Number.isSafeInteger(entry.height) ||
        entry.width <= 0 ||
        entry.height <= 0 ||
        entry.width > 65_536 ||
        entry.height > 65_536 ||
        entry.width !== matches[0].width ||
        entry.height !== matches[0].height
    )
  ) {
    recordDecision("rendition", "rendition_unverified", matches.length ? "conflicting" : "missing");
    return null;
  }
  recordDecision("rendition", "rendition_verified", "proven");
  return { width: matches[0].width, height: matches[0].height };
}

/**
 * Slot identity preserves shipped GUIDs; the release label uses independent
 * dimension evidence. Corrected titles must not manufacture a new source GUID.
 */
export function selectRenditions(
  item: ApiResultItem,
  preference: QualityPreference,
  hlsEnabled: boolean
) {
  if (item.sourceRef) {
    const parsed = youtubeSourceReferenceSchema.safeParse(item.sourceRef);
    if (!parsed.success || item.url_website !== youtubeWatchUrl(parsed.data)) return [];
    if ((item.sourceRenditions?.length ?? 0) > 5) return [];
    const identity = JSON.stringify(youtubeSourceIdentitySchema.strip().parse(parsed.data));
    const references = [parsed.data];
    for (const value of item.sourceRenditions ?? []) {
      const alternative = youtubeSourceReferenceSchema.safeParse(value);
      if (
        !alternative.success ||
        JSON.stringify(youtubeSourceIdentitySchema.strip().parse(alternative.data)) !== identity
      )
        return [];
      references.push(alternative.data);
    }
    const unique = [
      ...new Map(references.map((ref) => [youtubeRenditionIdentity(ref), ref])).values(),
    ];
    const renditions = unique
      .flatMap((sourceRef) => {
        const quality = resolutionBucket(sourceRef.selection.width, sourceRef.selection.height);
        if (quality === "UNKNOWN") return [];
        const field =
          quality === "2160p" || quality === "1080p"
            ? ("url_video_hd" as const)
            : quality === "720p"
              ? ("url_video" as const)
              : ("url_video_low" as const);
        return [
          {
            field,
            identity: youtubeRenditionIdentity(sourceRef),
            multiplier: 1,
            url: youtubeWatchUrl(sourceRef),
            dimensions: { width: sourceRef.selection.width, height: sourceRef.selection.height },
            quality,
            sourceRef,
          },
        ];
      })
      .sort(
        (a, b) =>
          resolutionRank(b.quality) - resolutionRank(a.quality) ||
          b.dimensions.width - a.dimensions.width ||
          b.dimensions.height - a.dimensions.height
      );
    return preference === "best"
      ? renditions.slice(0, 1)
      : renditions.filter((row) => preference === "all" || row.quality === preference);
  }
  const slots = [
    { field: "url_video_hd", identity: "1080p", multiplier: 1.6 },
    { field: "url_video", identity: "720p", multiplier: 1 },
    { field: "url_video_low", identity: "480p", multiplier: 0.4 },
  ] as const;
  const renditions = slots.flatMap((slot) => {
    const url = item[slot.field];
    if (!rightsPermit(item, url) || !isRenditionAllowed(url, hlsEnabled)) return [];
    const dimensions = renditionDimensions(item, url);
    const quality = dimensions ? resolutionBucket(dimensions.width, dimensions.height) : "UNKNOWN";
    return [{ ...slot, url, dimensions, quality }];
  });
  if (preference === "best") {
    // Unknown sources have no measured ordering; retain deterministic slot order
    // only when no supported, measured resolution is available.
    return [...renditions]
      .sort(
        (a, b) =>
          resolutionRank(b.quality) - resolutionRank(a.quality) ||
          (b.dimensions?.width ?? 0) - (a.dimensions?.width ?? 0) ||
          (b.dimensions?.height ?? 0) - (a.dimensions?.height ?? 0)
      )
      .slice(0, 1);
  }
  const selected =
    preference === "all"
      ? renditions
      : renditions.filter(
          (rendition) =>
            rendition.quality === preference ||
            // Preserve the configured catalogue selection for unknown sources,
            // but never turn that selection hint into a resolution claim.
            (rendition.quality === "UNKNOWN" && rendition.identity === preference)
        );
  // Deduplicate after preference selection: an unknown URL in both HD and
  // standard slots must remain selectable with the old standard-slot setting.
  const seen = new Set<string>();
  return selected.filter((rendition) => {
    if (seen.has(rendition.url)) return false;
    seen.add(rendition.url);
    return true;
  });
}

/** Bind one declared concrete rendition to its own proof before NZB/review production. */
export function itemForRendition(
  item: ApiResultItem,
  rendition: { url: string; sourceRef?: YoutubeSourceReference }
): ApiResultItem {
  if (!rendition.sourceRef) return item;
  const selected = youtubeSourceReferenceSchema.parse(rendition.sourceRef);
  const primary = youtubeSourceReferenceSchema.parse(item.sourceRef);
  if (
    rendition.url !== youtubeWatchUrl(selected) ||
    item.sourceAudioEvidence?.provider !== "youtube" ||
    item.sourceAudioEvidence.mediaIdentity !== youtubeRenditionFingerprint(primary) ||
    ![primary, ...(item.sourceRenditions ?? [])].some(
      (ref) => JSON.stringify(youtubeSourceReferenceSchema.parse(ref)) === JSON.stringify(selected)
    ) ||
    JSON.stringify(youtubeSourceIdentitySchema.strip().parse(primary)) !==
      JSON.stringify(youtubeSourceIdentitySchema.strip().parse(selected))
  )
    throw Error("Rendition proof mismatch");
  return {
    ...item,
    sourceRef: selected,
    sourceRenditions: undefined,
    duration: selected.selection.duration,
    sourceAssetFingerprint: youtubeRenditionFingerprint(selected),
    sourceVideoDimensions: [
      {
        url: youtubeWatchUrl(selected),
        width: selected.selection.width,
        height: selected.selection.height,
      },
    ],
    sourceAudioEvidence: {
      provider: "youtube",
      videoId: selected.videoId,
      channelId: selected.channelId,
      language: selected.selection.language,
      mediaIdentity: youtubeRenditionFingerprint(selected),
      selection: selected.selection,
    },
  };
}

/** Shared UI/review slot selector; source references never populate legacy video URL slots. */
export function renditionUrl(
  item: ApiResultItem,
  field: "url_video" | "url_video_hd" | "url_video_low"
): string {
  return item.sourceRef
    ? (selectRenditions(item, "all", false).find((row) => row.field === field)?.url ?? "")
    : item[field];
}

/** One selector shared by opaque UI downloads and explicit review; legacy slots stay unchanged. */
export function renditionSelector(
  rendition: ReturnType<typeof selectRenditions>[number]
): RenditionSelector {
  if ("sourceRef" in rendition) {
    const key = rendition.quality as RenditionSelector;
    if (!RENDITION_SELECTORS.includes(key)) throw Error("Unsupported measured rendition");
    return key;
  }
  return rendition.field === "url_video_hd" ? "hd" : rendition.field === "url_video" ? "sd" : "low";
}
export function selectedRendition(item: ApiResultItem, selector: RenditionSelector) {
  const choices = selectRenditions(item, "all", false);
  return (
    choices.find((row) => renditionSelector(row) === selector) ??
    (["hd", "sd", "low"].includes(selector)
      ? choices.find(
          (row) =>
            row.field ===
            (selector === "hd" ? "url_video_hd" : selector === "sd" ? "url_video" : "url_video_low")
        )
      : undefined)
  );
}
