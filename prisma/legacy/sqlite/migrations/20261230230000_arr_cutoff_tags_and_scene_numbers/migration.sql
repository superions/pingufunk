-- R2.4b: Persist Arr tags, quality/language profiles, release availability, scene/absolute numbering, and cutoff-unmet upgrade state.
ALTER TABLE "ArrSeries" ADD COLUMN "tagsJson" TEXT NOT NULL DEFAULT '[]';
ALTER TABLE "ArrSeries" ADD COLUMN "qualityProfileId" INTEGER;
ALTER TABLE "ArrSeries" ADD COLUMN "languageProfileId" INTEGER;

ALTER TABLE "ArrEpisode" ADD COLUMN "absoluteEpisodeNumber" INTEGER;
ALTER TABLE "ArrEpisode" ADD COLUMN "sceneSeasonNumber" INTEGER;
ALTER TABLE "ArrEpisode" ADD COLUMN "sceneEpisodeNumber" INTEGER;
ALTER TABLE "ArrEpisode" ADD COLUMN "sceneAbsoluteEpisodeNumber" INTEGER;
ALTER TABLE "ArrEpisode" ADD COLUMN "cutoffUnmet" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ArrEpisode" ADD COLUMN "currentQuality" TEXT;
ALTER TABLE "ArrEpisode" ADD COLUMN "currentLanguagesJson" TEXT NOT NULL DEFAULT '[]';

CREATE INDEX "ArrEpisode_seriesTvdbId_monitored_cutoffUnmet_idx"
  ON "ArrEpisode"("seriesTvdbId", "monitored", "cutoffUnmet");

ALTER TABLE "ArrMovie" ADD COLUMN "tagsJson" TEXT NOT NULL DEFAULT '[]';
ALTER TABLE "ArrMovie" ADD COLUMN "qualityProfileId" INTEGER;
ALTER TABLE "ArrMovie" ADD COLUMN "minimumAvailability" TEXT;
ALTER TABLE "ArrMovie" ADD COLUMN "isAvailable" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "ArrMovie" ADD COLUMN "cutoffUnmet" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ArrMovie" ADD COLUMN "currentQuality" TEXT;
ALTER TABLE "ArrMovie" ADD COLUMN "currentLanguagesJson" TEXT NOT NULL DEFAULT '[]';

CREATE INDEX "ArrMovie_monitored_cutoffUnmet_idx"
  ON "ArrMovie"("monitored", "cutoffUnmet");
