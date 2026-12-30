-- R4.3: Bounded automatic retry state on Download rows.
ALTER TABLE "Download" ADD COLUMN "retryCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Download" ADD COLUMN "nextRetryAt" DATETIME;

CREATE INDEX "Download_status_nextRetryAt_idx" ON "Download"("status", "nextRetryAt");
