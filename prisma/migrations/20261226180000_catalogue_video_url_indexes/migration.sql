-- Add B-tree indexes for CatalogueItem video URL lookups used during download
-- completion metadata enrichment (replaces sequential scans over ~600k rows).
CREATE INDEX "CatalogueItem_urlVideoHd_idx" ON "CatalogueItem"("urlVideoHd");
CREATE INDEX "CatalogueItem_urlVideo_idx" ON "CatalogueItem"("urlVideo");
CREATE INDEX "CatalogueItem_urlVideoLow_idx" ON "CatalogueItem"("urlVideoLow");
