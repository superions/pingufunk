import { Prisma } from "../../generated/postgresql/client";
import { prisma } from "@/lib/db";
import {
  escapeSqlLikeLiteral,
  extractFoldedQueryVariants,
  filterMatchedCatalogueEntries,
  resolveSearchWindow,
  resolveSortColumn,
  type CatalogueDownloadMetadata,
  type CatalogueEntry,
  type CatalogueRecentOptions,
  type CatalogueSearchQuery,
} from "./types";

interface PgCatalogueRow {
  id: string;
  channel: string;
  topic: string;
  title: string;
  description: string;
  duration: number;
  size: bigint | number;
  broadcastAt: number;
  catalogueUpdatedAt: number;
  urlWebsite: string;
  urlVideo: string;
  urlVideoHd: string;
  urlVideoLow: string;
  urlSubtitle: string;
  geo: string;
  isNew: boolean;
}

function mapPgRow(row: PgCatalogueRow): CatalogueEntry {
  return {
    id: row.id,
    channel: row.channel,
    topic: row.topic,
    title: row.title,
    description: row.description,
    duration: row.duration,
    size: Number(row.size),
    broadcastAt: row.broadcastAt,
    catalogueUpdatedAt: row.catalogueUpdatedAt,
    urlWebsite: row.urlWebsite,
    urlVideo: row.urlVideo,
    urlVideoHd: row.urlVideoHd,
    urlVideoLow: row.urlVideoLow,
    urlSubtitle: row.urlSubtitle,
    geo: row.geo ?? "",
    isNew: row.isNew,
  };
}

/**
 * Compile folded alphanumeric token variants into a stopword-free PostgreSQL `'simple'` tsquery.
 * Every token is strictly `[\p{L}\p{N}]+` so `to_tsquery('simple', ...)` never rejects syntax
 * and never drops German stopword-only titles (`"Es"`, `"Wir"`, `"Unter uns"`, `"Ohne dich"`).
 */
function buildPgSimpleTsQuery(raw: string): string | null {
  const variants = extractFoldedQueryVariants(raw);
  if (variants.length === 0) return null;
  const groupExprs = variants.map((tokens) => {
    const joined = tokens.map((token) => `${token}:*`).join(" & ");
    return tokens.length > 1 ? `(${joined})` : joined;
  });
  return groupExprs.length === 1 ? groupExprs[0] : groupExprs.join(" | ");
}

function buildPgFilterConditions(options: {
  minDurationSeconds?: number;
  future?: boolean;
  sinceTimestamp?: number;
  sortColumn?: Prisma.Sql;
  channels?: string[];
  excludeChannels?: string[];
}): Prisma.Sql[] {
  const conditions: Prisma.Sql[] = [];
  if (options.sinceTimestamp && options.sinceTimestamp > 0 && options.sortColumn) {
    conditions.push(Prisma.sql`${options.sortColumn} >= ${options.sinceTimestamp}`);
  }
  if (options.minDurationSeconds && options.minDurationSeconds > 0) {
    conditions.push(Prisma.sql`"duration" >= ${options.minDurationSeconds}`);
  }
  if (options.future === false) {
    conditions.push(Prisma.sql`"broadcastAt" <= ${Math.floor(Date.now() / 1000)}`);
  }
  if (options.channels && options.channels.length > 0) {
    const lowered = options.channels.map((c) => c.toLowerCase());
    conditions.push(Prisma.sql`LOWER("channel") IN (${Prisma.join(lowered)})`);
  }
  if (options.excludeChannels && options.excludeChannels.length > 0) {
    const lowered = options.excludeChannels.map((c) => c.toLowerCase());
    conditions.push(Prisma.sql`LOWER("channel") NOT IN (${Prisma.join(lowered)})`);
  }
  return conditions;
}

/**
 * Build stopword-free `'simple'` GIN predicates per query clause:
 * - Clauses targeting `title`/`topic`/`channel` hit `CatalogueItem_fts_idx` (`"searchText"`).
 * - Clauses targeting `description` hit `CatalogueItem_description_fts_idx` (`"descriptionSearch"`)
 *   and are never erroneously pushed into `"searchText"`.
 * - Mixed clauses OR both GIN predicates cleanly.
 */
function buildPgTextPredicates(queries: CatalogueSearchQuery["queries"]): Prisma.Sql[] {
  const predicates: Prisma.Sql[] = [];
  for (const clause of queries) {
    const raw = clause.query.trim();
    if (!raw) continue;
    const tsQuery = buildPgSimpleTsQuery(raw);
    if (!tsQuery) continue;

    const fields = clause.fields.length > 0 ? clause.fields : ["topic", "title"];
    const targetsMain = fields.some((f) => f === "title" || f === "topic" || f === "channel");
    const targetsDescription = fields.includes("description");

    if (targetsMain && targetsDescription) {
      predicates.push(
        Prisma.sql`(to_tsvector('simple', "searchText") @@ to_tsquery('simple', ${tsQuery}) OR to_tsvector('simple', "descriptionSearch") @@ to_tsquery('simple', ${tsQuery}))`
      );
    } else if (targetsDescription) {
      predicates.push(
        Prisma.sql`to_tsvector('simple', "descriptionSearch") @@ to_tsquery('simple', ${tsQuery})`
      );
    } else if (targetsMain) {
      predicates.push(
        Prisma.sql`to_tsvector('simple', "searchText") @@ to_tsquery('simple', ${tsQuery})`
      );
    }
  }
  return predicates;
}

/**
 * Rank exact title/topic matches (0) before word-boundary prefix matches (1) and general GIN hits (2)
 * so short titles (`"M"`, `"24"`) are never truncated behind newer prefix matches in `fetchLimit`.
 */
function buildPgRelevanceOrderSql(queries: CatalogueSearchQuery["queries"]): Prisma.Sql | null {
  for (const clause of queries) {
    const raw = clause.query.trim();
    if (!raw) continue;
    const fields = clause.fields.length > 0 ? clause.fields : ["topic", "title"];
    const cols: Prisma.Sql[] = [];
    if (fields.includes("title")) cols.push(Prisma.raw('"title"'));
    if (fields.includes("topic")) cols.push(Prisma.raw('"topic"'));
    if (cols.length === 0) continue;

    const lowerNeedle = raw.toLocaleLowerCase("de-DE");
    const escaped = escapeSqlLikeLiteral(lowerNeedle);
    const spacePrefix = `${escaped} %`;
    const hyphenPrefix = `${escaped}-%`;
    const colonPrefix = `${escaped}:%`;

    const exactConds = cols.map((col) => Prisma.sql`LOWER(${col}) = ${lowerNeedle}`);
    const prefixConds = cols.flatMap((col) => [
      Prisma.sql`LOWER(${col}) LIKE ${spacePrefix} ESCAPE '\\'`,
      Prisma.sql`LOWER(${col}) LIKE ${hyphenPrefix} ESCAPE '\\'`,
      Prisma.sql`LOWER(${col}) LIKE ${colonPrefix} ESCAPE '\\'`,
    ]);

    return Prisma.sql`CASE WHEN ${Prisma.join(exactConds, " OR ")} THEN 0 WHEN ${Prisma.join(prefixConds, " OR ")} THEN 1 ELSE 2 END ASC`;
  }
  return null;
}

export async function searchPgCatalogue(query: CatalogueSearchQuery): Promise<CatalogueEntry[]> {
  const { limit, offset, fetchLimit } = resolveSearchWindow(query);
  const resolvedSort = resolveSortColumn(query.sortBy);
  const sortDir = query.sortOrder === "asc" ? Prisma.raw("ASC") : Prisma.raw("DESC");

  const conditions = [...buildPgFilterConditions(query), ...buildPgTextPredicates(query.queries)];
  const relevanceSql = buildPgRelevanceOrderSql(query.queries);
  const baseOrderSql =
    resolvedSort === "broadcastAt"
      ? Prisma.sql`"broadcastAt" ${sortDir}, "id" ASC`
      : Prisma.sql`"catalogueUpdatedAt" ${sortDir}, "broadcastAt" ${sortDir}, "id" ASC`;
  const orderBySql = relevanceSql
    ? Prisma.sql`ORDER BY ${relevanceSql}, ${baseOrderSql}`
    : Prisma.sql`ORDER BY ${baseOrderSql}`;

  const whereSql =
    conditions.length > 0 ? Prisma.sql`WHERE ${Prisma.join(conditions, " AND ")}` : Prisma.empty;
  const rows = await prisma.$queryRaw<PgCatalogueRow[]>(Prisma.sql`
    SELECT "id", "channel", "topic", "title", "description", "duration", "size",
           "broadcastAt", "catalogueUpdatedAt", "urlWebsite", "urlVideo",
           "urlVideoHd", "urlVideoLow", "urlSubtitle", "geo", "isNew"
    FROM "CatalogueItem"
    ${whereSql}
    ${orderBySql}
    LIMIT ${fetchLimit}
  `);

  return filterMatchedCatalogueEntries(rows.map(mapPgRow), query.queries, offset, limit);
}

export async function recentPgCatalogue(
  options: CatalogueRecentOptions = {}
): Promise<CatalogueEntry[]> {
  const limit = Math.max(1, Math.min(options.limit ?? 500, 10_000));
  const offset = Math.max(0, options.offset ?? 0);
  const sortColumn =
    options.sortBy === "broadcastAt"
      ? Prisma.raw('"broadcastAt"')
      : Prisma.raw('"catalogueUpdatedAt"');

  const conditions = buildPgFilterConditions({ ...options, sortColumn });
  const orderBySql =
    options.sortBy === "broadcastAt"
      ? Prisma.sql`ORDER BY "broadcastAt" DESC, "id" ASC`
      : Prisma.sql`ORDER BY "catalogueUpdatedAt" DESC, "broadcastAt" DESC, "id" ASC`;
  const whereSql =
    conditions.length > 0 ? Prisma.sql`WHERE ${Prisma.join(conditions, " AND ")}` : Prisma.empty;
  const rows = await prisma.$queryRaw<PgCatalogueRow[]>(Prisma.sql`
    SELECT "id", "channel", "topic", "title", "description", "duration", "size",
           "broadcastAt", "catalogueUpdatedAt", "urlWebsite", "urlVideo",
           "urlVideoHd", "urlVideoLow", "urlSubtitle", "geo", "isNew"
    FROM "CatalogueItem"
    ${whereSql}
    ${orderBySql}
    LIMIT ${limit} OFFSET ${offset}
  `);
  return rows.map(mapPgRow);
}

export async function findPgDownloadMetadataByVideoUrl(
  videoUrl: string
): Promise<CatalogueDownloadMetadata | null> {
  if (!videoUrl) return null;
  const bare = videoUrl.split("#", 1)[0];
  if (!bare) return null;
  // Match the partial md5() expression B-trees first, then verify exact URL equality against collisions.
  const rows = await prisma.$queryRaw<
    Array<{
      urlSubtitle: string;
      channel: string;
      broadcastAt: number;
      topic: string;
      title: string;
      description: string;
    }>
  >(Prisma.sql`
    SELECT "urlSubtitle", "channel", "broadcastAt", "topic", "title", "description"
    FROM "CatalogueItem"
    WHERE ("urlVideoHd" <> '' AND md5("urlVideoHd") = md5(${bare}) AND "urlVideoHd" = ${bare})
       OR ("urlVideo" <> '' AND md5("urlVideo") = md5(${bare}) AND "urlVideo" = ${bare})
       OR ("urlVideoLow" <> '' AND md5("urlVideoLow") = md5(${bare}) AND "urlVideoLow" = ${bare})
    ORDER BY CASE WHEN "urlSubtitle" <> '' THEN 0 ELSE 1 END, "broadcastAt" DESC, "id" ASC
    LIMIT 1
  `);
  const preferred = rows[0];
  if (!preferred) return null;
  return {
    urlSubtitle: preferred.urlSubtitle.trim() ? preferred.urlSubtitle.trim() : null,
    channel: preferred.channel.trim(),
    broadcastAt: Number.isFinite(Number(preferred.broadcastAt)) ? Number(preferred.broadcastAt) : 0,
    ...(preferred.topic.trim() ? { topic: preferred.topic.trim() } : {}),
    ...(preferred.title.trim() ? { title: preferred.title.trim() } : {}),
    ...(preferred.description.trim() ? { description: preferred.description.trim() } : {}),
  };
}
