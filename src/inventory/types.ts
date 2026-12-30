export interface InventoryEpisodeSnapshot {
  sonarrEpisodeId: number;
  seriesTvdbId: number;
  seasonNumber: number;
  episodeNumber: number;
  title: string;
  airDate: string | null;
  airDateUtc: Date | null;
  runtimeMinutes: number | null;
  monitored: boolean;
  hasFile: boolean;
  syncedAt: Date;
}

export interface InventorySeriesSnapshot {
  tvdbId: number;
  sonarrId: number;
  title: string;
  aliases: string[];
  seriesType: "standard" | "daily" | "anime";
  imdbId: string | null;
  tmdbId: number | null;
  tvMazeId: number | null;
  tvRageId: number | null;
  monitored: boolean;
  syncedAt: Date;
  episodes: InventoryEpisodeSnapshot[];
}

export interface InventoryMovieSnapshot {
  tmdbId: number;
  radarrId: number;
  imdbId: string | null;
  title: string;
  originalTitle: string;
  aliases: string[];
  year: number | null;
  runtimeMinutes: number | null;
  monitored: boolean;
  hasFile: boolean;
  syncedAt: Date;
}

export interface InventoryTargetSeries {
  tvdbId: number;
  title: string;
  monitored: boolean;
}

interface InventoryTargetMovie {
  tmdbId: number;
  title: string;
  year: number | null;
  monitored: boolean;
}

export interface InventoryTargetsResponse {
  mode: "targets";
  series: InventoryTargetSeries[];
  movies: InventoryTargetMovie[];
}

interface InventoryAppStatus {
  enabled: boolean;
  count: number;
  missingCount: number;
  episodeCount?: number;
  lastSyncedAt: string | null;
  stale: boolean;
  lastError: string | null;
}

export interface InventorySyncStatus {
  syncing: boolean;
  intervalMinutes: number;
  sonarr: InventoryAppStatus;
  radarr: InventoryAppStatus;
}
