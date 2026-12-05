import type { HttpRequestBudget } from "@/lib/fetch-retry";
import type { SonarrShow } from "@/services/sonarr-provider";
import type { TmdbMovieData } from "@/types";

export interface SeriesLookupInput {
  tvdbId?: number | null;
  imdbId?: string | null;
  tmdbId?: number | null;
  tvMazeId?: number | null;
  tvRageId?: number | null;
  title?: string | null;
  aliases?: string[];
}

export interface MovieLookupInput {
  tmdbId?: number | null;
  imdbId?: string | null;
  title?: string | null;
  year?: number | null;
}

/** Injectable Arr metadata source: reads the persistent ArrInventory snapshot first, falling back to live Arr only on cold start. */
export interface ArrMetadataSource {
  getSeries(tvdbId: number, budget?: HttpRequestBudget): Promise<SonarrShow | null>;
  getMovie(
    tmdbId: number | null,
    imdbId: string | null,
    budget?: HttpRequestBudget
  ): Promise<TmdbMovieData | null>;
  listMonitoredMovies(budget: HttpRequestBudget): Promise<TmdbMovieData[]>;
}
