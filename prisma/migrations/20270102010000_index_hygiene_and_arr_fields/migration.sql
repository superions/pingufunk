-- W2.2: Add nullable Arr snapshot fields (O(1) metadata-only DDL in PostgreSQL 11+, zero table rewrite)
ALTER TABLE "ArrEpisode" ADD COLUMN "absoluteEpisodeNumber" INTEGER;
ALTER TABLE "ArrMovie" ADD COLUMN "status" TEXT;
ALTER TABLE "ArrMovie" ADD COLUMN "minimumAvailability" TEXT;

-- Replace redundant single-column Download(status) index with composite queue & history indexes
DROP INDEX "Download_status_idx";
CREATE INDEX "Download_status_priority_createdAt_id_idx" ON "Download"("status", "priority", "createdAt", "id");
CREATE INDEX "Download_status_completedAt_idx" ON "Download"("status", "completedAt");

-- Add expiresAt indexes matching periodic pruneExpiredDatabaseCaches() sweeps
CREATE INDEX "SourceEnrichment_expiresAt_idx" ON "SourceEnrichment"("expiresAt");
CREATE INDEX "TvdbSeries_expiresAt_idx" ON "TvdbSeries"("expiresAt");
CREATE INDEX "TmdbMovie_expiresAt_idx" ON "TmdbMovie"("expiresAt");
