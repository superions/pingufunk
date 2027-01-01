import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { PRODUCT_NAME } from "@/lib/brand";
import { getShowsUrl } from "@/lib/env";
import { fetchWithRetry } from "@/lib/fetch-retry";
import { isSafeDownloadUrl } from "@/lib/ip-safety";
import type { RequestBudgetLike } from "@/types/budget";
import { ProviderResponseError, readBoundedProviderJson } from "@/lib/bounded-provider-json";
import {
  mediathekProgrammeBindingSchema,
  type MediathekProgrammeBinding,
} from "@/lib/mediathek-programme";
import { logger } from "@/lib/logger";
import { createProcessSingleton } from "@/lib/process-singleton";
import type { TvdbData } from "@/types";

interface LocalShow {
  tvdbId: number;
  name: string;
  germanName: string;
  aliases: string[];
  mediathekProgrammes?: MediathekProgrammeBinding[];
  episodes: Array<{
    name: string;
    seasonNumber: number;
    episodeNumber: number;
    aired: string | null;
    runtime?: number | null;
  }>;
}

interface ShowsCatalogueState {
  localShows: Map<number, LocalShow>;
  localShowsLoaded: boolean;
  bundledLocalShowsCache: Map<number, LocalShow> | null;
  bundledLocalShowsPromise: Promise<Map<number, LocalShow>> | null;
  lastShowsFetchTime: number;
}

function getShowsState(): ShowsCatalogueState {
  return createProcessSingleton<ShowsCatalogueState>("metadata.showsCatalogue", () => ({
    localShows: new Map<number, LocalShow>(),
    localShowsLoaded: false,
    bundledLocalShowsCache: null,
    bundledLocalShowsPromise: null,
    lastShowsFetchTime: 0,
  }));
}

const SHOWS_REFRESH_INTERVAL_MS = 60 * 60 * 1000;

const localShowsSchema = z
  .array(
    z.object({
      tvdbId: z.number().int().positive(),
      name: z.string().min(1).max(500),
      germanName: z.string().max(500),
      aliases: z.array(z.string().max(500)).max(1000),
      mediathekProgrammes: z.array(mediathekProgrammeBindingSchema).max(100).optional(),
      episodes: z
        .array(
          z.object({
            name: z.string(),
            seasonNumber: z.number().int().nonnegative(),
            episodeNumber: z.number().int().positive(),
            aired: z.string().nullable(),
            runtime: z.number().finite().nonnegative().nullable().optional(),
          })
        )
        .max(100_000),
    })
  )
  .max(10_000);

async function fetchConfiguredRemoteShows(
  showsUrl: string,
  budget?: RequestBudgetLike
): Promise<LocalShow[] | null> {
  try {
    const url = new URL(showsUrl);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hash ||
      !isSafeDownloadUrl(url.href)
    )
      throw new ProviderResponseError();
    const response = await fetchWithRetry(
      url.href,
      { headers: { "User-Agent": PRODUCT_NAME } },
      { requestBudget: budget, pinDns: true }
    );
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    const shows = localShowsSchema.parse(
      await readBoundedProviderJson(
        response,
        budget?.deadlineAt ?? Date.now() + 15_000,
        8 * 1024 * 1024
      )
    );
    if (new Set(shows.map((show) => show.tvdbId)).size !== shows.length)
      throw new ProviderResponseError();
    return shows;
  } catch {
    logger.warn("Metadata", "Unable to refresh remote shows catalogue; using bundled data");
    return null;
  }
}

export async function loadLocalShows(budget?: RequestBudgetLike): Promise<void> {
  const state = getShowsState();
  const now = Date.now();
  if (state.localShowsLoaded && now - state.lastShowsFetchTime < SHOWS_REFRESH_INTERVAL_MS) return;

  try {
    // Bundled data/shows.json is pinned to the image; remote updates require explicit SHOWS_URL opt-in.
    const configuredUrl = getShowsUrl();
    let shows = configuredUrl ? await fetchConfiguredRemoteShows(configuredUrl, budget) : null;
    if (budget && Date.now() >= budget.deadlineAt) throw new ProviderResponseError();

    if (!shows) {
      const showsPath = path.join(process.cwd(), "data", "shows.json");
      const fileContent = await fs.readFile(showsPath, "utf-8");
      shows = localShowsSchema.parse(JSON.parse(fileContent));
    }

    state.localShows = new Map();
    for (const show of shows) {
      state.localShows.set(show.tvdbId, show);
    }
    state.localShowsLoaded = true;
    state.lastShowsFetchTime = now;
  } catch {
    logger.error("Metadata", "Failed to load local shows catalogue");
    if (budget) throw new ProviderResponseError();
  }
}

function localShowMetadata(show: LocalShow): TvdbData {
  return {
    id: show.tvdbId,
    name: show.name,
    germanName: show.germanName,
    aliases: show.aliases.map((name) => ({ language: "deu", name })),
    ...(show.mediathekProgrammes ? { mediathekProgrammes: show.mediathekProgrammes } : {}),
    episodes: show.episodes.map((ep) => ({
      name: ep.name,
      seasonNumber: ep.seasonNumber,
      episodeNumber: ep.episodeNumber,
      aired: ep.aired ? new Date(ep.aired) : null,
      runtime: ep.runtime || null,
    })),
  };
}

export function getLocalShow(tvdbId: number): TvdbData | null {
  const show = getShowsState().localShows.get(tvdbId);
  return show ? localShowMetadata(show) : null;
}

export async function readBundledLocalShow(tvdbId: number): Promise<TvdbData | null> {
  const loaded = getLocalShow(tvdbId);
  if (loaded) return loaded;
  const state = getShowsState();
  if (!state.bundledLocalShowsCache) {
    state.bundledLocalShowsPromise ??= fs
      .readFile(path.join(process.cwd(), "data", "shows.json"), "utf8")
      .then((file) => {
        const shows = localShowsSchema.parse(JSON.parse(file));
        const map = new Map(shows.map((item) => [item.tvdbId, item]));
        state.bundledLocalShowsCache = map;
        return map;
      })
      .catch((error) => {
        state.bundledLocalShowsPromise = null;
        throw error;
      });
    await state.bundledLocalShowsPromise;
  }
  const show = state.bundledLocalShowsCache!.get(tvdbId);
  return show ? localShowMetadata(show) : null;
}

/** Curated coordinates retain precedence, while provider episodes fill gaps. */
export function supplementLocalShow(local: TvdbData | null, provider: TvdbData): TvdbData {
  if (!local) return provider;
  if (provider.id !== local.id) throw new ProviderResponseError();
  const coordinates = new Set(
    local.episodes.map((episode) => `${episode.seasonNumber}:${episode.episodeNumber}`)
  );
  const supplements = new Map<string, TvdbData["episodes"]>();
  for (const episode of provider.episodes) {
    const key = `${episode.seasonNumber}:${episode.episodeNumber}`;
    supplements.set(key, [...(supplements.get(key) ?? []), episode]);
  }
  return {
    ...local,
    episodes: [
      ...local.episodes.map((episode) => {
        const candidates = supplements.get(`${episode.seasonNumber}:${episode.episodeNumber}`);
        const supplement =
          candidates?.length === 1 &&
          candidates[0].name.normalize("NFC").trim().toLocaleLowerCase("de-DE") ===
            episode.name.normalize("NFC").trim().toLocaleLowerCase("de-DE")
            ? candidates[0]
            : null;
        return supplement
          ? {
              ...episode,
              aired: episode.aired ?? supplement.aired,
              runtime: episode.runtime ?? supplement.runtime,
            }
          : episode;
      }),
      ...provider.episodes.filter(
        (episode) => !coordinates.has(`${episode.seasonNumber}:${episode.episodeNumber}`)
      ),
    ],
  };
}

export async function getCatalogueShowIdentities(budget?: RequestBudgetLike) {
  await loadLocalShows(budget);
  return [...getShowsState().localShows.values()].map((show) => ({
    targetId: show.tvdbId,
    names: [...new Set([show.germanName, show.name, ...show.aliases].filter(Boolean))],
    year: show.episodes
      .map((episode) => (episode.aired ? Number(episode.aired.slice(0, 4)) : null))
      .filter((year): year is number => year !== null && Number.isSafeInteger(year))
      .reduce<number | null>((a, b) => (a === null ? b : Math.min(a, b)), null),
  }));
}
