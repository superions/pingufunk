import { z } from "zod";
import { getCredentialSetting } from "@/lib/settings";
import { ProviderResponseError } from "@/lib/bounded-provider-json";

const TMDB_API_URL = "https://api.themoviedb.org/3";

export async function getTmdbApiKey(): Promise<string | null> {
  const token = await getCredentialSetting("api.tmdb.key");
  // Legacy v3 API keys require a URL query parameter. Only read-access
  // bearer tokens may be used across this server-side credential boundary.
  return token?.startsWith("eyJ") ? token : null;
}

export function getTmdbAuthHeaders(apiKey: string): HeadersInit {
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

export function getTmdbApiUrl(endpoint: string): string {
  return `${TMDB_API_URL}${endpoint}`;
}

export interface TmdbAlternativeTitle {
  iso_3166_1: string;
  title: string;
}

export interface TmdbMovieDetails {
  id: number;
  imdb_id: string | null;
  title: string;
  original_title: string;
  runtime: number | null;
  release_date: string | null;
  alternative_titles?: {
    titles?: TmdbAlternativeTitle[];
    results?: TmdbAlternativeTitle[];
  };
}

export interface TmdbMultiSearchResult {
  mediaType: "movie" | "tv" | "unknown";
  tmdbId: number | null;
}

export type TmdbMultiSearchOutcome =
  | { status: "hit"; mediaType: "movie" | "tv"; tmdbId: number }
  | { status: "miss" | "unconfigured" | "error"; mediaType: "unknown"; tmdbId: null };

export class ProgrammeIdentityConflictError extends Error {}

const alternativeTitleSchema = z.object({
  iso_3166_1: z.string().max(16),
  title: z.string().max(500),
});

export function parseTmdbMovieDetails(payload: unknown): TmdbMovieDetails {
  const parsed = z
    .object({
      id: z.number().int().positive().max(2_147_483_647),
      imdb_id: z
        .string()
        .regex(/^tt\d{7,10}$/)
        .nullable(),
      title: z.string().trim().min(1).max(500),
      original_title: z.string().trim().min(1).max(500),
      runtime: z.number().int().nonnegative().max(100_000).nullable(),
      release_date: z
        .string()
        .regex(/^(?:\d{4}-\d{2}-\d{2})?$/)
        .nullable(),
      alternative_titles: z
        .object({
          titles: z.array(alternativeTitleSchema).max(500).optional(),
          results: z.array(alternativeTitleSchema).max(500).optional(),
        })
        .optional(),
    })
    .safeParse(payload);
  if (!parsed.success) throw new ProviderResponseError();
  return parsed.data;
}
