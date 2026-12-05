-- PostgreSQL-only local MediathekView catalogue tables and German GIN full-text index.
-- SQLite keeps its reconstructible catalogue in a separate catalogue.sqlite file (WAL + FTS5).

CREATE TABLE "CatalogueItem" (
    "id" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "duration" INTEGER NOT NULL DEFAULT 0,
    "size" BIGINT NOT NULL DEFAULT 0,
    "broadcastAt" INTEGER NOT NULL DEFAULT 0,
    "catalogueUpdatedAt" INTEGER NOT NULL DEFAULT 0,
    "urlWebsite" TEXT NOT NULL DEFAULT '',
    "urlVideo" TEXT NOT NULL DEFAULT '',
    "urlVideoHd" TEXT NOT NULL DEFAULT '',
    "urlVideoLow" TEXT NOT NULL DEFAULT '',
    "urlSubtitle" TEXT NOT NULL DEFAULT '',
    "isNew" BOOLEAN NOT NULL DEFAULT false,
    "syncGeneration" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "CatalogueItem_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CatalogueSyncState" (
    "key" TEXT NOT NULL,
    "itemCount" INTEGER NOT NULL DEFAULT 0,
    "syncGeneration" INTEGER NOT NULL DEFAULT 0,
    "lastFullSyncAt" TIMESTAMPTZ(3),
    "lastDiffSyncAt" TIMESTAMPTZ(3),
    "fullEtag" TEXT,
    "fullLastModified" TEXT,
    "diffEtag" TEXT,
    "diffLastModified" TEXT,
    "lastError" TEXT,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CatalogueSyncState_pkey" PRIMARY KEY ("key")
);

CREATE INDEX "CatalogueItem_channel_topic_idx" ON "CatalogueItem"("channel", "topic");
CREATE INDEX "CatalogueItem_broadcastAt_idx" ON "CatalogueItem"("broadcastAt");
CREATE INDEX "CatalogueItem_catalogueUpdatedAt_idx" ON "CatalogueItem"("catalogueUpdatedAt");
CREATE INDEX "CatalogueItem_fts_idx" ON "CatalogueItem" USING GIN (
    to_tsvector('german', coalesce("title", '') || ' ' || coalesce("topic", '') || ' ' || coalesce("channel", ''))
);
