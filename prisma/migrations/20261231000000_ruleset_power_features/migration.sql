-- R3.1b: Allow multiple rulesets per (tvdbId, topic) and add priority, coordinate mapping & extractField.
DROP INDEX "GeneratedRuleset_tvdbId_topic_key";

ALTER TABLE "GeneratedRuleset" ADD COLUMN "priority" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "GeneratedRuleset" ADD COLUMN "seasonOffset" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "GeneratedRuleset" ADD COLUMN "episodeOffset" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "GeneratedRuleset" ADD COLUMN "staticSeason" INTEGER;
ALTER TABLE "GeneratedRuleset" ADD COLUMN "seasonMapJson" TEXT NOT NULL DEFAULT '{}';
ALTER TABLE "GeneratedRuleset" ADD COLUMN "extractField" TEXT NOT NULL DEFAULT 'title';

CREATE INDEX "GeneratedRuleset_tvdbId_topic_idx" ON "GeneratedRuleset"("tvdbId", "topic");
