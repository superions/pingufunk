import type { CatalogueMetadata } from "@/lib/catalogue-metadata";
import type { UiRenditionDetail } from "@/lib/ui-search-coverage";
import type { UiNzbDownloads } from "@/types";

export interface SearchResult extends CatalogueMetadata {
  id: string;
  channel: string;
  topic: string;
  title: string;
  description: string;
  timestamp: number;
  duration: number;
  size: number;
  url_video: string;
  url_video_hd: string;
  url_video_low?: string;
  url_website: string;
  geo?: string;
  category?: "movie" | "tv" | "unknown";
  resolution?: string | null;
  subtitleLanguages?: string[];
  availableUntil?: string | null;
  providerId?: string;
  renditionDetails?: Partial<Record<keyof UiNzbDownloads, UiRenditionDetail>>;
  nzbDownloads: UiNzbDownloads;
  nzbFingerprints: UiNzbDownloads;
}

export type SearchMediaType = "all" | "series" | "movie";

export interface ClientQualityFilters {
  hideSpecialEditions: boolean;
  hdOnly: boolean;
  minDurationMinutes: number;
}
