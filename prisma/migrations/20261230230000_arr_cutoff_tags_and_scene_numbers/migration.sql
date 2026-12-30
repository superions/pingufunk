-- R2.4b: Persist Arr tags, quality/language profiles, release availability, scene/absolute numbering, and cutoff-unmet upgrade state.
ALTER TABLE "ArrSeries"
  ADD COLUMN "tagsJson" TEXT NOT NULL DEFAULT '[]',
  ADD COLUMN "qualityProfileId" INTEGER,
  ADD COLUMN "languageProfileId" INTEGER;

ALTER TABLE "ArrEpisode"
  ADD COLUMN "absoluteEpisodeNumber" INTEGER,
  ADD COLUMN "sceneSeasonNumber" INTEGER,
  ADD COLUMN "sceneEpisodeNumber" INTEGER,
  ADD COLUMN "sceneAbsoluteEpisodeNumber" INTEGER,
  ADD COLUMN "cutoffUnmet" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "currentQuality" TEXT,
  ADD COLUMN "currentLanguagesJson" TEXT NOT NULL DEFAULT '[]';

CREATE INDEX "ArrEpisode_seriesTvdbId_monitored_cutoffUnmet_idx"
  ON "ArrEpisode"("seriesTvdbId", "monitored", "cutoffUnmet");

ALTER TABLE "ArrMovie"
  ADD COLUMN "tagsJson" TEXT NOT NULL DEFAULT '[]',
  ADD COLUMN "qualityProfileId" INTEGER,
  ADD COLUMN "minimumAvailability" TEXT,
  ADD COLUMN "isAvailable" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "cutoffUnmet" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "currentQuality" TEXT,
  ADD COLUMN "currentLanguagesJson" TEXT NOT NULL DEFAULT '[]';

CREATE INDEX "ArrMovie_monitored_cutoffUnmet_idx"
  ON "ArrMovie"("monitored", "cutoffUnmet");
