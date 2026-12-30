-- R2.2a: Extension-free, stopword-free PostgreSQL catalogue search parity with SQLite FTS5.
-- Adds normalized search columns (`searchText` for title/topic/channel, `descriptionSearch` for description)
-- and replaces the German stopword-dropping GIN index with `'simple'` GIN indexes (0 extensions required;
-- compatible with NOSUPERUSER and arbitrary custom `?schema=` installations).

ALTER TABLE "CatalogueItem"
    ADD COLUMN "searchText" TEXT NOT NULL DEFAULT '',
    ADD COLUMN "descriptionSearch" TEXT NOT NULL DEFAULT '';

-- Best-effort backfill for already-populated rows prior to the next full/diff sync.
UPDATE "CatalogueItem"
SET
    "searchText" = lower(replace(coalesce("title", '') || ' ' || coalesce("topic", '') || ' ' || coalesce("channel", ''), 'ß', 'ss')),
    "descriptionSearch" = lower(replace(coalesce("description", ''), 'ß', 'ss'))
WHERE "searchText" = '' AND "descriptionSearch" = '';

DROP INDEX IF EXISTS "CatalogueItem_fts_idx";

CREATE INDEX "CatalogueItem_fts_idx"
    ON "CatalogueItem"
    USING GIN (to_tsvector('simple', "searchText"));

CREATE INDEX "CatalogueItem_description_fts_idx"
    ON "CatalogueItem"
    USING GIN (to_tsvector('simple', "descriptionSearch"));
