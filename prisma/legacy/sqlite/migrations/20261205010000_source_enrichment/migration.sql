-- Reconstructible persistent source enrichment cache.
CREATE TABLE "SourceEnrichment" (
    "urlHash" TEXT NOT NULL PRIMARY KEY,
    "sourceModule" TEXT NOT NULL,
    "audioLanguage" TEXT,
    "originalVersion" BOOLEAN NOT NULL DEFAULT false,
    "audioDescription" BOOLEAN NOT NULL DEFAULT false,
    "signLanguage" BOOLEAN NOT NULL DEFAULT false,
    "clearSpeech" BOOLEAN NOT NULL DEFAULT false,
    "width" INTEGER,
    "height" INTEGER,
    "availableUntil" DATETIME,
    "extraJson" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ok',
    "enrichedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" DATETIME NOT NULL
);

CREATE INDEX "SourceEnrichment_sourceModule_expiresAt_idx" ON "SourceEnrichment"("sourceModule", "expiresAt");
