-- R2.3: Persist TVDB v4 absolute episode numbers on TvdbEpisode for anime/long-running series matching.
ALTER TABLE "TvdbEpisode" ADD COLUMN "absoluteNumber" INTEGER;
