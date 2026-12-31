#!/usr/bin/env bash
set -euo pipefail

export DATABASE_PROVIDER=postgresql
export PINGUFUNK_TEST_BACKEND=postgresql

CI_PG_IMAGE="${PINGUFUNK_CI_POSTGRES_IMAGE:-postgres:18-alpine}"
case "$CI_PG_IMAGE" in
  postgres:17-alpine|postgres:18-alpine) ;;
  *) echo "Only reviewed disposable PostgreSQL test images are allowed" >&2; exit 1 ;;
esac

# Disposable, loopback-only PostgreSQL with a per-run password. Never use
# these synthetic credentials or this container for a production endpoint.
CI_PG_PASSWORD="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
export POSTGRES_PASSWORD="$CI_PG_PASSWORD"
CI_PG_CONTAINER="pingufunk-ci-pg-${RANDOM}-${RANDOM}"
CI_PG_NETWORK="${CI_PG_CONTAINER}-net"
CI_PG_STARTED=0
CI_PG_NETWORK_CREATED=0

cleanup() {
  rm -rf coverage 2>/dev/null || true
  if [[ "$CI_PG_STARTED" == "1" ]]; then
    if [[ "$(docker inspect --format '{{.State.Paused}}' "$CI_PG_CONTAINER" 2>/dev/null || true)" == "true" ]]; then
      docker unpause "$CI_PG_CONTAINER" >/dev/null || true
    fi
    docker stop "$CI_PG_CONTAINER" >/dev/null || true
  fi
  if [[ "$CI_PG_NETWORK_CREATED" == "1" ]]; then
    docker network rm "$CI_PG_NETWORK" >/dev/null || true
  fi
}
trap cleanup EXIT

docker network create "$CI_PG_NETWORK" >/dev/null
CI_PG_NETWORK_CREATED=1
docker run --rm -d --name "$CI_PG_CONTAINER" --network "$CI_PG_NETWORK" \
  -e POSTGRES_PASSWORD \
  -p 127.0.0.1::5432 "$CI_PG_IMAGE" >/dev/null
CI_PG_STARTED=1

ready=0
for ((attempt = 0; attempt < 30; attempt++)); do
  # initdb briefly starts a socket-only setup server; wait for final TCP.
  if docker exec "$CI_PG_CONTAINER" pg_isready -q -h 127.0.0.1 -U postgres; then
    ready=1
    break
  fi
  sleep 1
done
if [[ "$ready" != "1" ]]; then
  echo "Disposable PostgreSQL did not become ready" >&2
  exit 1
fi

address="$(docker port "$CI_PG_CONTAINER" 5432/tcp)"
port="${address##*:}"
if [[ ! "$port" =~ ^[0-9]+$ ]]; then
  echo "Disposable PostgreSQL loopback port unavailable" >&2
  exit 1
fi

# Pass synthetic passwords through stdin, not process arguments or logs.
printf "CREATE ROLE pingufunk_qa_import LOGIN PASSWORD '%s';\nCREATE ROLE pingufunk_qa_runtime LOGIN PASSWORD '%s';\nCREATE ROLE pingufunk_qa_denied LOGIN PASSWORD '%s';\n" \
  "$CI_PG_PASSWORD" "$CI_PG_PASSWORD" "$CI_PG_PASSWORD" |
  docker exec -i "$CI_PG_CONTAINER" psql -v ON_ERROR_STOP=1 -U postgres -d postgres >/dev/null
unset POSTGRES_PASSWORD

for database in pingufunk_qa pingufunk_qa_fresh; do
  docker exec "$CI_PG_CONTAINER" psql -v ON_ERROR_STOP=1 -U postgres -d postgres \
    -c "CREATE DATABASE ${database}" >/dev/null
  DATABASE_URL="postgresql://postgres:${CI_PG_PASSWORD}@127.0.0.1:${port}/${database}" \
    node node_modules/prisma/build/index.js migrate deploy --config prisma.config.ts
done

docker exec "$CI_PG_CONTAINER" psql -v ON_ERROR_STOP=1 -U postgres -d pingufunk_qa_fresh \
  -c 'CREATE SCHEMA p11_other_target' >/dev/null
DATABASE_URL="postgresql://postgres:${CI_PG_PASSWORD}@127.0.0.1:${port}/pingufunk_qa_fresh?schema=p11_other_target" \
  node node_modules/prisma/build/index.js migrate deploy --config prisma.config.ts
docker exec "$CI_PG_CONTAINER" psql -v ON_ERROR_STOP=1 -U postgres -d pingufunk_qa_fresh \
  -c 'GRANT USAGE ON SCHEMA p11_other_target TO pingufunk_qa_import' \
  -c 'GRANT SELECT ON ALL TABLES IN SCHEMA p11_other_target TO pingufunk_qa_import' >/dev/null

docker exec "$CI_PG_CONTAINER" psql -v ON_ERROR_STOP=1 -U postgres -d pingufunk_qa_fresh \
  -c 'GRANT CONNECT ON DATABASE pingufunk_qa_fresh TO pingufunk_qa_import' \
  -c 'GRANT USAGE ON SCHEMA public TO pingufunk_qa_import' \
  -c 'GRANT ALL ON ALL TABLES IN SCHEMA public TO pingufunk_qa_import' \
  -c 'GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO pingufunk_qa_import' \
  >/dev/null

docker exec "$CI_PG_CONTAINER" psql -v ON_ERROR_STOP=1 -U postgres -d pingufunk_qa \
  -c 'CREATE SCHEMA p07_identity AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA p09_runtime AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA p09_review AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA p06_delivery AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA p11_prepare AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA p12_settings AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA p17_catalogue AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA p17_mapping AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA p17_jobs AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA p15_reads AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA p15_enqueues AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA p15_workers AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA p15_reconnect AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA p17_source_workers AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA hls_progress AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA p2_metadata AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA p3_sources AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA p4_catalogue AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA a5_protocol AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA auto_migrate AUTHORIZATION pingufunk_qa_runtime' \
  -c 'CREATE SCHEMA r73_backup AUTHORIZATION pingufunk_qa_runtime' \
  -c 'GRANT CONNECT ON DATABASE pingufunk_qa TO pingufunk_qa_runtime' \
  -c 'GRANT USAGE ON SCHEMA public TO pingufunk_qa_runtime' \
  -c 'GRANT SELECT ON TABLE "_prisma_migrations" TO pingufunk_qa_runtime' \
  -c 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "TvdbSeries", "TvdbEpisode", "Download", "EnqueueIntent", "Config", "GeneratedRuleset", "TopicCategory", "TmdbMovie", "ArrSeries", "ArrEpisode", "ArrMovie", "SourceEnrichment", "ActivityEvent", "CatalogueItem", "CatalogueSyncState", "MigrationCheckpoint" TO pingufunk_qa_runtime' \
  -c 'GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO pingufunk_qa_runtime' \
  >/dev/null

docker exec "$CI_PG_CONTAINER" psql -v ON_ERROR_STOP=1 -U postgres -d pingufunk_qa \
  -c 'GRANT CONNECT ON DATABASE pingufunk_qa TO pingufunk_qa_denied' \
  -c 'GRANT USAGE ON SCHEMA public TO pingufunk_qa_denied' \
  -c 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "Config" TO pingufunk_qa_denied' \
  -c 'GRANT SELECT ON TABLE "MigrationCheckpoint" TO pingufunk_qa_denied' \
  >/dev/null

# Consolidated single Vitest cold start for all standard PostgreSQL and dual-backend suites.
standard_pg_tests=()
for test_file in tests/integration/*.test.ts; do
  case "$(basename "$test_file")" in
    sqlite-runtime.test.ts|postgresql-reconnect.test.ts|postgresql-write-boundary.test.ts|postgresql-import.test.ts)
      continue
      ;;
    *)
      standard_pg_tests+=("$test_file")
      ;;
  esac
done

pg_coverage_args=()
if [[ "${PINGUFUNK_PG_COVERAGE:-1}" == "1" ]]; then
  export PINGUFUNK_PG_COVERAGE=1
  pg_coverage_args=(--coverage)
fi

PINGUFUNK_REQUIRE_PG_TESTS=1 \
  PINGUFUNK_TEST_DATABASE_URL="postgresql://pingufunk_qa_runtime:${CI_PG_PASSWORD}@127.0.0.1:${port}/pingufunk_qa" \
  DATABASE_URL="postgresql://pingufunk_qa_runtime:${CI_PG_PASSWORD}@127.0.0.1:${port}/pingufunk_qa" \
  node scripts/test/run-vitest.mjs -- --run --project integration-postgresql "${pg_coverage_args[@]}" "${standard_pg_tests[@]}"

# Pause only this harness-owned container, after the parallel CRUD suites finish.
DATABASE_URL="postgresql://pingufunk_qa_runtime:${CI_PG_PASSWORD}@127.0.0.1:${port}/pingufunk_qa?schema=p15_reconnect" \
  node node_modules/prisma/build/index.js migrate deploy --config prisma.config.ts
PINGUFUNK_REQUIRE_PG_RECONNECT_TESTS=1 \
  PINGUFUNK_TEST_RECONNECT_CONTAINER="$CI_PG_CONTAINER" \
  PINGUFUNK_TEST_DATABASE_URL="postgresql://pingufunk_qa_runtime:${CI_PG_PASSWORD}@127.0.0.1:${port}/pingufunk_qa?schema=p15_reconnect" \
  DATABASE_URL="postgresql://pingufunk_qa_runtime:${CI_PG_PASSWORD}@127.0.0.1:${port}/pingufunk_qa?schema=p15_reconnect" \
  node scripts/test/run-vitest.mjs -- --run --project integration-postgresql tests/integration/postgresql-reconnect.test.ts

# Write-boundary (pingufunk_qa / denied role) and fresh-import (pingufunk_qa_fresh / import role)
# target completely separate databases and roles; run them concurrently.
PINGUFUNK_REQUIRE_PG_TESTS=1 \
  PINGUFUNK_TEST_DENIED_URL="postgresql://pingufunk_qa_denied:${CI_PG_PASSWORD}@127.0.0.1:${port}/pingufunk_qa" \
  DATABASE_URL="postgresql://pingufunk_qa_denied:${CI_PG_PASSWORD}@127.0.0.1:${port}/pingufunk_qa" \
  node scripts/test/run-vitest.mjs -- --run --project integration-postgresql tests/integration/postgresql-write-boundary.test.ts &
denied_pid=$!

PINGUFUNK_REQUIRE_PG_IMPORT_TESTS=1 \
  PINGUFUNK_TEST_IMPORT_URL="postgresql://pingufunk_qa_import:${CI_PG_PASSWORD}@127.0.0.1:${port}/pingufunk_qa_fresh" \
  DATABASE_URL="postgresql://pingufunk_qa_import:${CI_PG_PASSWORD}@127.0.0.1:${port}/pingufunk_qa_fresh" \
  node scripts/test/run-vitest.mjs -- --run --project integration-postgresql tests/integration/postgresql-import.test.ts &
import_pid=$!

pg_tail_status=0
wait "$denied_pid" || pg_tail_status=1
wait "$import_pid" || pg_tail_status=1
exit "$pg_tail_status"
