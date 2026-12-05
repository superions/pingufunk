-- Append-only protocol/taxonomy metadata for Newznab external series IDs, daily series type, and subtitle languages.
ALTER TABLE "ArrSeries"
  ADD COLUMN "seriesType" TEXT NOT NULL DEFAULT 'standard',
  ADD COLUMN "imdbId" TEXT,
  ADD COLUMN "tmdbId" INTEGER,
  ADD COLUMN "tvMazeId" INTEGER,
  ADD COLUMN "tvRageId" INTEGER;

CREATE INDEX "ArrSeries_imdbId_idx" ON "ArrSeries"("imdbId");
CREATE INDEX "ArrSeries_tmdbId_idx" ON "ArrSeries"("tmdbId");
CREATE INDEX "ArrSeries_tvMazeId_idx" ON "ArrSeries"("tvMazeId");
CREATE INDEX "ArrSeries_tvRageId_idx" ON "ArrSeries"("tvRageId");

ALTER TABLE "SourceEnrichment"
  ADD COLUMN "subtitleLanguagesJson" TEXT;
