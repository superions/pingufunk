import { HttpRequestBudget } from "@/lib/fetch-retry";
import { decisionFailure } from "@/lib/decision-diagnostics-runtime";
import { getSetting } from "@/lib/settings";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { classifyLanguageEdition } from "@/lib/language-editions";
import type { ApiResultItem } from "@/types";
import type { ResolvedStream, SourceAudioEvidence, SourceEnrichmentContext } from "./types";
import {
  ardEdition,
  getArdMedia,
  isArdHlsMediaEntry,
  isArdHlsUrl,
  isArdProgressiveMp4,
} from "./ard";
import { isArteProgressiveUrl, parseArteProgressiveEdition } from "./arte";
import { srfSource } from "./srf";
import { verifyYoutubeAudio, youtubeSource } from "./youtube";
import {
  clearEnrichmentMemoryState,
  getStoredEnrichments,
  mediaSourceIdentity,
  urlIdentityHash,
} from "./enrichment-store";
import { getSourceModule, selectSourceModule, sourceModules } from "./modules";
import { enrichSourceAudio, enrichTvCandidates, enrichTvMatches } from "./batch-enrichment";

export {
  sourceModules,
  getSourceModule,
  selectSourceModule,
  enrichSourceAudio,
  enrichTvCandidates,
  enrichTvMatches,
  mediaSourceIdentity,
  urlIdentityHash,
  clearEnrichmentMemoryState,
};

/**
 * Revalidate stored provider audio evidence before worker-side MKV/MP4 language tagging.
 * Uses ARD Page-Gateway, ARTE rendition identity, or YouTube audio proof without legacy HbbTV OPA v3.
 */
export async function verifySourceAudio(
  expected: SourceAudioEvidence,
  url: string,
  budget: HttpRequestBudget,
  signal?: AbortSignal
): Promise<SourceAudioEvidence> {
  signal?.throwIfAborted();
  if (expected.provider === "youtube") {
    return verifyYoutubeAudio(expected, url, signal);
  }
  if (expected.provider === "arte_hbbtv") {
    if (!isArteProgressiveUrl(url) || mediaSourceIdentity(url) !== expected.mediaIdentity)
      throw decisionFailure("language", "source_evidence_mismatch", "conflicting");
    const filenameEdition = parseArteProgressiveEdition(url, expected.videoId);
    if (filenameEdition?.audioLanguage === expected.language) return expected;
    // Check persisted SourceEnrichment if URL filename lacks version code.
    const stored = await getStoredEnrichments([url]);
    const row = stored.get(urlIdentityHash(url));
    if (row && row.audioLanguage && isGermanLanguageCode(row.audioLanguage)) return expected;
    throw decisionFailure("language", "source_evidence_mismatch", "conflicting");
  }
  if (expected.provider === "zdf_media") {
    if (mediaSourceIdentity(url) !== expected.mediaIdentity)
      throw decisionFailure("language", "source_evidence_mismatch", "conflicting");
    const stored = await getStoredEnrichments([url]);
    const row = stored.get(urlIdentityHash(url));
    if (
      row &&
      row.sourceModule === "zdf" &&
      row.audioLanguage &&
      isGermanLanguageCode(row.audioLanguage) &&
      !row.audioDescription &&
      !row.signLanguage
    ) {
      return expected;
    }
    throw decisionFailure("language", "source_evidence_mismatch", "conflicting");
  }
  const isMp4 = isArdProgressiveMp4(url);
  const isHls = !isMp4 && isArdHlsUrl(url);
  if ((!isMp4 && !isHls) || mediaSourceIdentity(url) !== expected.mediaIdentity)
    throw decisionFailure("language", "source_evidence_mismatch", "conflicting");
  const media = await getArdMedia(expected.videoId, budget, signal);
  const edition = ardEdition(media, url);
  if (edition) {
    if (edition.audioLanguage !== expected.language)
      throw decisionFailure("language", "source_evidence_mismatch", "conflicting");
    return expected;
  }
  if (isHls && media.some((entry) => entry.url === url && isArdHlsMediaEntry(entry))) {
    const stored = await getStoredEnrichments([url]);
    const row = stored.get(urlIdentityHash(url));
    if (
      row &&
      row.sourceModule === "ard" &&
      row.status === "ok" &&
      row.audioLanguage === expected.language &&
      !row.audioDescription &&
      !row.signLanguage
    ) {
      return expected;
    }
  }
  throw decisionFailure("language", "source_evidence_mismatch", "conflicting");
}

/** Generic HLS stream resolution dispatched across source modules implementing `resolveStream`. */
export async function resolveSourceStream(
  url: string,
  ctx: SourceEnrichmentContext & { maxHeight?: number }
): Promise<ResolvedStream | null> {
  for (const mod of sourceModules) {
    if (!mod.resolveStream) continue;
    const resolved = await mod.resolveStream(url, ctx);
    if (resolved) return resolved;
  }
  return null;
}

/** Dynamic status overview of all registered isolated source modules (ARD, ZDF, ARTE, SRF, YouTube, Generic). */
export async function getSourceModulesOverview() {
  return Promise.all(
    sourceModules.map(async (mod) => ({
      id: mod.id,
      name: mod.name,
      description: mod.description,
      supportsStreaming: Boolean(mod.supportsStreaming),
      status: mod.getStatus ? await mod.getStatus() : { enabled: true, healthy: true },
    }))
  );
}

/** Compatibility bridge for GET /api/providers backed directly by the 5 source modules. */
export async function getProvidersOverview() {
  const [mvEnabled, orfEnabled] = await Promise.all([
    getSetting("provider.mediathekview.enabled").then((v) => v !== "false"),
    getSetting("provider.orf.enabled").then((v) => v === "true"),
  ]);
  const [srfStatus, ytStatus] = await Promise.all([
    srfSource.getStatus!(),
    youtubeSource.getStatus!(),
  ]);
  return [
    {
      id: "mediathekview",
      name: "MediathekView (DE/AT/CH)",
      country: "DE",
      capabilities: {
        supportsHls: true,
        supportsDirectDownload: true,
        requiresProxy: false,
        hasOfficialApi: false,
      },
      status: { enabled: mvEnabled, healthy: true },
    },
    {
      id: "orf",
      name: "ORF ON (AT)",
      country: "AT",
      capabilities: {
        supportsHls: true,
        supportsDirectDownload: true,
        requiresProxy: true,
        hasOfficialApi: false,
      },
      status: { enabled: orfEnabled, healthy: true },
    },
    {
      id: "srf",
      name: srfSource.name,
      country: "CH",
      capabilities: {
        supportsHls: true,
        supportsDirectDownload: false,
        requiresProxy: true,
        hasOfficialApi: true,
      },
      status: srfStatus,
    },
    {
      id: "youtube",
      name: youtubeSource.name,
      country: "DE",
      capabilities: {
        supportsHls: false,
        supportsDirectDownload: true,
        requiresProxy: false,
        hasOfficialApi: false,
      },
      status: ytStatus,
    },
  ];
}

export function isItemGermanAudio(item: ApiResultItem): boolean {
  return classifyLanguageEdition(item).audioLanguage === "de";
}
