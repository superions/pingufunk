-- Replace the German Snowball GIN index on CatalogueItem with a language-neutral
-- `simple` GIN index over Unicode-NFD + NFC re-normalized + Latin-ligature folded text
-- (zero stopwords, zero extensions, zero extra columns). Uses strictly pg_catalog built-ins
-- so pg_dump/pg_restore and custom schemas remain safe even with an empty search_path.
-- No semicolon inside the $$ body so statement-splitting test harnesses stay compatible.
CREATE OR REPLACE FUNCTION "pingufunk_fold_search"(input TEXT)
RETURNS TEXT
LANGUAGE SQL
IMMUTABLE
STRICT
PARALLEL SAFE
AS $$
  SELECT pg_catalog.translate(
    pg_catalog.replace(
      pg_catalog.replace(
        pg_catalog.replace(
          pg_catalog.replace(
            pg_catalog.replace(
              pg_catalog.replace(
                pg_catalog.normalize(
                  pg_catalog.regexp_replace(
                    pg_catalog.normalize(input, 'NFD'),
                    E'[\u0300-\u036f]',
                    '',
                    'g'
                  ),
                  'NFC'
                ),
                'ß', 'ss'
              ),
              'ẞ', 'ss'
            ),
            'Æ', 'ae'
          ),
          'æ', 'ae'
        ),
        'Œ', 'oe'
      ),
      'œ', 'oe'
    ),
    'ØøŁłĐđ/_.-–—''’+<',
    'oolldd          '
  )
$$;

DROP INDEX IF EXISTS "CatalogueItem_fts_idx";

CREATE INDEX "CatalogueItem_fts_idx" ON "CatalogueItem" USING GIN (
  to_tsvector(
    'simple',
    "pingufunk_fold_search"(
      coalesce("title", '') || ' ' || coalesce("topic", '') || ' ' || coalesce("channel", '')
    )
  )
);
