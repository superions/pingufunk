-- Reconstructible TMDB movie cache and read-only Sonarr/Radarr inventory snapshots.
CREATE TABLE "TmdbMovie" (
    "tmdbId" INTEGER NOT NULL PRIMARY KEY,
    "imdbId" TEXT,
    "title" TEXT NOT NULL,
    "germanTitle" TEXT NOT NULL,
    "aliasesJson" TEXT NOT NULL DEFAULT '[]',
    "productionYear" INTEGER,
    "runtimeMinutes" INTEGER,
    "cachedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" DATETIME NOT NULL
);

CREATE TABLE "ArrSeries" (
    "tvdbId" INTEGER NOT NULL PRIMARY KEY,
    "sonarrId" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "aliasesJson" TEXT NOT NULL DEFAULT '[]',
    "monitored" BOOLEAN NOT NULL DEFAULT true,
    "syncedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE "ArrEpisode" (
    "sonarrEpisodeId" INTEGER NOT NULL PRIMARY KEY,
    "seriesTvdbId" INTEGER NOT NULL,
    "seasonNumber" INTEGER NOT NULL,
    "episodeNumber" INTEGER NOT NULL,
    "title" TEXT NOT NULL DEFAULT '',
    "airDate" TEXT,
    "airDateUtc" DATETIME,
    "runtimeMinutes" INTEGER,
    "monitored" BOOLEAN NOT NULL DEFAULT false,
    "hasFile" BOOLEAN NOT NULL DEFAULT false,
    "syncedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ArrEpisode_seriesTvdbId_fkey" FOREIGN KEY ("seriesTvdbId") REFERENCES "ArrSeries" ("tvdbId") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "ArrMovie" (
    "tmdbId" INTEGER NOT NULL PRIMARY KEY,
    "radarrId" INTEGER NOT NULL,
    "imdbId" TEXT,
    "title" TEXT NOT NULL,
    "originalTitle" TEXT NOT NULL,
    "aliasesJson" TEXT NOT NULL DEFAULT '[]',
    "year" INTEGER,
    "runtimeMinutes" INTEGER,
    "monitored" BOOLEAN NOT NULL DEFAULT true,
    "hasFile" BOOLEAN NOT NULL DEFAULT false,
    "syncedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX "TmdbMovie_imdbId_idx" ON "TmdbMovie"("imdbId");
CREATE INDEX "ArrSeries_monitored_idx" ON "ArrSeries"("monitored");
CREATE INDEX "ArrEpisode_seriesTvdbId_monitored_hasFile_idx" ON "ArrEpisode"("seriesTvdbId", "monitored", "hasFile");
CREATE INDEX "ArrMovie_monitored_hasFile_idx" ON "ArrMovie"("monitored", "hasFile");
CREATE INDEX "ArrMovie_imdbId_idx" ON "ArrMovie"("imdbId");
