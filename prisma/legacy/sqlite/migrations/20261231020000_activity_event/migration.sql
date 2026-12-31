-- Reconstructible redacted operational audit log (R6.5).
CREATE TABLE "ActivityEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "category" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "durationMs" INTEGER,
    "resultCount" INTEGER,
    "enrichmentStatus" TEXT,
    "errorCode" TEXT,
    "detail" TEXT,
    "releaseSampleJson" TEXT
);

CREATE INDEX "ActivityEvent_createdAt_idx" ON "ActivityEvent"("createdAt");
CREATE INDEX "ActivityEvent_category_createdAt_idx" ON "ActivityEvent"("category", "createdAt");
CREATE INDEX "ActivityEvent_outcome_createdAt_idx" ON "ActivityEvent"("outcome", "createdAt");
