-- R2.1a: Dual-backend cache expiry indexes, Download queueOrder + composite queue/history indexes, and TopicCategory expiry
ALTER TABLE "Download" ADD COLUMN "queueOrder" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "TopicCategory" ADD COLUMN "expiresAt" DATETIME;

DROP INDEX IF EXISTS "TopicCategory_topic_idx";

CREATE INDEX "TvdbSeries_expiresAt_idx" ON "TvdbSeries"("expiresAt");
CREATE INDEX "TmdbMovie_expiresAt_idx" ON "TmdbMovie"("expiresAt");
CREATE INDEX "SourceEnrichment_expiresAt_idx" ON "SourceEnrichment"("expiresAt");
CREATE INDEX "Download_status_priority_queueOrder_createdAt_id_idx" ON "Download"("status", "priority", "queueOrder", "createdAt", "id");
CREATE INDEX "Download_status_completedAt_createdAt_idx" ON "Download"("status", "completedAt", "createdAt");
CREATE INDEX "TopicCategory_expiresAt_idx" ON "TopicCategory"("expiresAt");
