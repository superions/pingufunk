import { getSetting } from "@/lib/settings";
import type { ApiResultItem } from "@/types";
import type { ResolvedStream, SourceEnrichmentContext } from "./types";
import { arteVideoId, resolveArteSeriesEditions } from "./arte";
import { isSrfEnabled, searchSrfItems } from "./srf";
import { readYoutubeMetadata, YoutubeMetadataError } from "./youtube/metadata";
import { readYoutubeCataloguePage, type YoutubeCatalogueChecks } from "./youtube/catalogue";
import { resolveYoutubeMedia } from "./youtube/resolve";
import { clearEnrichmentMemoryState, mediaSourceIdentity } from "./enrichment-store";
import { sourceModules } from "./modules";
import { enrichSourceAudio, enrichTvCandidates, enrichTvMatches } from "./batch-enrichment";

export {
  enrichSourceAudio,
  enrichTvCandidates,
  enrichTvMatches,
  mediaSourceIdentity,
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

/** Resolve the declarative background-warmup execution lane (`http` vs `subprocess`) for an item. */
export function resolveSourceWarmupLane(item: ApiResultItem): "http" | "subprocess" {
  const mod = sourceModules.find((candidate) => candidate.matches(item));
  return mod?.enrichmentProfile.warmupLane ?? "http";
}

/** Generic HLS stream resolution dispatched across source modules implementing `resolveStream`. */
export async function resolveSourceStream(
  url: string,
  ctx: SourceEnrichmentContext & { maxHeight?: number }
): Promise<ResolvedStream | null> {
  for (const mod of sourceModules) {
    if (!mod.resolveStream) continue;
    const resolved = await mod.resolveStream(url, ctx);
    if (resolved) return { ...resolved, sourceModule: resolved.sourceModule ?? mod.id };
  }
  return null;
}

/** Dynamic status overview of all registered isolated source modules (ARD, ZDF, ARTE, ORF, SRF, YouTube, Generic). */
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

/** Compatibility bridge for GET /api/providers driven declaratively by `SourceModule.providerCard`. */
export async function getProvidersOverview() {
  const mvEnabled = await getSetting("provider.mediathekview.enabled").then((v) => v !== "false");
  const cardModules = sourceModules
    .filter((mod) => Boolean(mod.providerCard))
    .sort((a, b) => (a.providerCard?.order ?? 100) - (b.providerCard?.order ?? 100));
  const moduleCards = await Promise.all(
    cardModules.map(async (mod) => {
      const card = mod.providerCard!;
      const status = mod.getStatus ? await mod.getStatus() : { enabled: true, healthy: true };
      return {
        id: card.id,
        name: card.name,
        country: card.country,
        capabilities: card.capabilities,
        status,
      };
    })
  );
  return [
    {
      id: "mediathekview",
      name: "MediathekView (DE/AT/CH)",
      country: "DE" as const,
      capabilities: {
        supportsHls: true,
        supportsDirectDownload: true,
        requiresProxy: false,
        hasOfficialApi: false,
      },
      status: { enabled: mvEnabled, healthy: true },
    },
    ...moduleCards,
  ];
}
