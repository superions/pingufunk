-- Reconstructible TMDB movie cache and read-only Sonarr/Radarr inventory snapshots.
CREATE TABLE "TmdbMovie" (
    "tmdbId" INTEGER NOT NULL,
    "imdbId" TEXT,
    "title" TEXT NOT NULL,
    "germanTitle" TEXT NOT NULL,
    "aliasesJson" TEXT NOT NULL DEFAULT '[]',
    "productionYear" INTEGER,
    "runtimeMinutes" INTEGER,
    "cachedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "TmdbMovie_pkey" PRIMARY KEY ("tmdbId")
);

CREATE TABLE "ArrSeries" (
    "tvdbId" INTEGER NOT NULL,
    "sonarrId" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "aliasesJson" TEXT NOT NULL DEFAULT '[]',
    "monitored" BOOLEAN NOT NULL DEFAULT true,
    "syncedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ArrSeries_pkey" PRIMARY KEY ("tvdbId")
);

CREATE TABLE "ArrEpisode" (
    "sonarrEpisodeId" INTEGER NOT NULL,
    "seriesTvdbId" INTEGER NOT NULL,
    "seasonNumber" INTEGER NOT NULL,
    "episodeNumber" INTEGER NOT NULL,
    "title" TEXT NOT NULL DEFAULT '',
    "airDate" TEXT,
    "airDateUtc" TIMESTAMPTZ(3),
    "runtimeMinutes" INTEGER,
    "monitored" BOOLEAN NOT NULL DEFAULT false,
    "hasFile" BOOLEAN NOT NULL DEFAULT false,
    "syncedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ArrEpisode_pkey" PRIMARY KEY ("sonarrEpisodeId")
);

CREATE TABLE "ArrMovie" (
    "tmdbId" INTEGER NOT NULL,
    "radarrId" INTEGER NOT NULL,
    "imdbId" TEXT,
    "title" TEXT NOT NULL,
    "originalTitle" TEXT NOT NULL,
    "aliasesJson" TEXT NOT NULL DEFAULT '[]',
    "year" INTEGER,
    "runtimeMinutes" INTEGER,
    "monitored" BOOLEAN NOT NULL DEFAULT true,
    "hasFile" BOOLEAN NOT NULL DEFAULT false,
    "syncedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ArrMovie_pkey" PRIMARY KEY ("tmdbId")
);

CREATE INDEX "TmdbMovie_imdbId_idx" ON "TmdbMovie"("imdbId");
CREATE INDEX "ArrSeries_monitored_idx" ON "ArrSeries"("monitored");
CREATE INDEX "ArrEpisode_seriesTvdbId_monitored_hasFile_idx" ON "ArrEpisode"("seriesTvdbId", "monitored", "hasFile");
CREATE INDEX "ArrMovie_monitored_hasFile_idx" ON "ArrMovie"("monitored", "hasFile");
CREATE INDEX "ArrMovie_imdbId_idx" ON "ArrMovie"("imdbId");

ALTER TABLE "ArrEpisode" ADD CONSTRAINT "ArrEpisode_seriesTvdbId_fkey" FOREIGN KEY ("seriesTvdbId") REFERENCES "ArrSeries"("tvdbId") ON DELETE CASCADE ON UPDATE CASCADE;
