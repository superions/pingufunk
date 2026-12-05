-- Reconstructible persistent source enrichment cache.
CREATE TABLE "SourceEnrichment" (
    "urlHash" TEXT NOT NULL,
    "sourceModule" TEXT NOT NULL,
    "audioLanguage" TEXT,
    "originalVersion" BOOLEAN NOT NULL DEFAULT false,
    "audioDescription" BOOLEAN NOT NULL DEFAULT false,
    "signLanguage" BOOLEAN NOT NULL DEFAULT false,
    "clearSpeech" BOOLEAN NOT NULL DEFAULT false,
    "width" INTEGER,
    "height" INTEGER,
    "availableUntil" TIMESTAMPTZ(3),
    "extraJson" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ok',
    "enrichedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SourceEnrichment_pkey" PRIMARY KEY ("urlHash")
);

CREATE INDEX "SourceEnrichment_sourceModule_expiresAt_idx" ON "SourceEnrichment"("sourceModule", "expiresAt");
