import { getSetting } from "@/lib/settings";
import { classifyLanguageEdition } from "@/lib/language-editions";
import type { ApiResultItem } from "@/types";
import type { ResolvedStream, SourceEnrichmentContext } from "./types";
import { arteVideoId, resolveArteSeriesEditions } from "./arte";
import { isSrfEnabled, searchSrfItems, srfSource } from "./srf";
import { orfSource } from "./orf";
import { youtubeSource } from "./youtube";
import { readYoutubeMetadata, YoutubeMetadataError } from "./youtube/metadata";
import { readYoutubeCataloguePage, type YoutubeCatalogueChecks } from "./youtube/catalogue";
import { resolveYoutubeMedia } from "./youtube/resolve";
import {
  clearEnrichmentMemoryState,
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
  arteVideoId,
  resolveArteSeriesEditions,
  isSrfEnabled,
  searchSrfItems,
  readYoutubeMetadata,
  YoutubeMetadataError,
  readYoutubeCataloguePage,
  resolveYoutubeMedia,
  type YoutubeCatalogueChecks,
};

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

/** Dynamic status overview of all registered isolated source modules (ARD, ZDF, ARTE, SRF, ORF, YouTube, Generic). */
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

/** Compatibility bridge for GET /api/providers backed directly by the source modules. */
export async function getProvidersOverview() {
  const mvEnabled = await getSetting("provider.mediathekview.enabled").then((v) => v !== "false");
  const [orfStatus, srfStatus, ytStatus] = await Promise.all([
    orfSource.getStatus!(),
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
      name: orfSource.name,
      country: "AT",
      capabilities: {
        supportsHls: true,
        supportsDirectDownload: true,
        requiresProxy: true,
        hasOfficialApi: false,
      },
      status: orfStatus,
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
