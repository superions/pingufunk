-- R2.2b: Persist MediathekView Filmliste geographic availability column (`Geo`, col 18)
-- across PostgreSQL `CatalogueItem` in parity with SQLite `catalogue.sqlite`.

ALTER TABLE "CatalogueItem"
    ADD COLUMN "geo" TEXT NOT NULL DEFAULT '';
