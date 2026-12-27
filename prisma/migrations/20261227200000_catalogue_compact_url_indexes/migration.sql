-- Replace raw URL B-trees and unused (channel, topic) index on CatalogueItem with
-- compact partial md5() expression B-trees (pg_upgrade-safe, excluding empty URLs)
-- and configure heap fillfactor = 80 so unchanged daily full-sync rows use HOT updates.
DROP INDEX IF EXISTS "CatalogueItem_urlVideoHd_idx";
DROP INDEX IF EXISTS "CatalogueItem_urlVideo_idx";
DROP INDEX IF EXISTS "CatalogueItem_urlVideoLow_idx";
DROP INDEX IF EXISTS "CatalogueItem_channel_topic_idx";

CREATE INDEX "CatalogueItem_urlVideoHd_md5_idx"
  ON "CatalogueItem" USING btree (md5("urlVideoHd"))
  WHERE "urlVideoHd" <> '';

CREATE INDEX "CatalogueItem_urlVideo_md5_idx"
  ON "CatalogueItem" USING btree (md5("urlVideo"))
  WHERE "urlVideo" <> '';

CREATE INDEX "CatalogueItem_urlVideoLow_md5_idx"
  ON "CatalogueItem" USING btree (md5("urlVideoLow"))
  WHERE "urlVideoLow" <> '';

ALTER TABLE "CatalogueItem" SET (fillfactor = 80);
