#!/usr/bin/env bash
set -euo pipefail

# Disposable TLS/container rehearsal only. No production endpoint, credentials,
# media or existing database is used. Images must be built from this checkout.
MIGRATOR_IMAGE="${PINGUFUNK_SMOKE_MIGRATOR_IMAGE:-pingufunk-smoke-migrator}"
RUNNER_IMAGE="${PINGUFUNK_SMOKE_RUNNER_IMAGE:-pingufunk-smoke-runner}"
ROLLBACK_IMAGE="${PINGUFUNK_SMOKE_ROLLBACK_IMAGE:-}"
SQLITE_ROLLBACK_IMAGE="${PINGUFUNK_SMOKE_SQLITE_ROLLBACK_IMAGE:-}"
SOURCE_VARIANT="${PINGUFUNK_SMOKE_SOURCE_VARIANT:-bootstrap}"
[[ "$SOURCE_VARIANT" == bootstrap || "$SOURCE_VARIANT" == current ]] || {
  echo "Unknown disposable source variant" >&2; exit 1;
}
if [[ -n "$ROLLBACK_IMAGE" ]]; then
  [[ "$ROLLBACK_IMAGE" =~ ^sha256:[0-9a-f]{64}$ ]] || {
    echo "Rollback rehearsal requires an immutable local image ID" >&2; exit 1;
  }
  [[ "$(docker image inspect "$ROLLBACK_IMAGE" --format '{{.Id}}')" == "$ROLLBACK_IMAGE" ]] || exit 1
  [[ "$(docker image inspect "$RUNNER_IMAGE" --format '{{.Id}}')" != "$ROLLBACK_IMAGE" ]] || {
    echo "Rollback image must be distinct from the candidate application" >&2; exit 1;
  }
fi
if [[ -n "$SQLITE_ROLLBACK_IMAGE" ]]; then
  [[ "$SOURCE_VARIANT" == bootstrap && "$SQLITE_ROLLBACK_IMAGE" =~ ^sha256:[0-9a-f]{64}$ ]] || {
    echo "Original-source rollback requires bootstrap and an immutable SQLite image" >&2; exit 1;
  }
  [[ "$(docker image inspect "$SQLITE_ROLLBACK_IMAGE" --format '{{.Id}}')" == "$SQLITE_ROLLBACK_IMAGE" ]]
  [[ "$(docker image inspect "$RUNNER_IMAGE" --format '{{.Id}}')" != "$SQLITE_ROLLBACK_IMAGE" ]]
fi
SMOKE_ID="${RANDOM}-${RANDOM}"
PG_CONTAINER="pingufunk-smoke-pg-${SMOKE_ID}"
APP_CONTAINER="pingufunk-smoke-app-${SMOKE_ID}"
SMOKE_NETWORK="pingufunk-smoke-net-${SMOKE_ID}"
SMOKE_PARENT="$(pwd)/downloads"
mkdir -p "$SMOKE_PARENT"
SMOKE_ROOT="$(mktemp -d "${SMOKE_PARENT}/pg-smoke.XXXXXXXX")"
chmod 700 "$SMOKE_ROOT"
SMOKE_PG_STARTED=0
SMOKE_APP_STARTED=0
stop_app() {
  # Complete removal before this owned name is reused for the next image.
  docker stop "$APP_CONTAINER" >/dev/null
  docker rm "$APP_CONTAINER" >/dev/null
  SMOKE_APP_STARTED=0
}
SMOKE_NETWORK_CREATED=0
cleanup() {
  if [[ "$SMOKE_APP_STARTED" == "1" ]]; then stop_app; fi
  if [[ "$SMOKE_PG_STARTED" == "1" ]]; then docker stop "$PG_CONTAINER" >/dev/null; fi
  if [[ "$SMOKE_NETWORK_CREATED" == "1" ]]; then docker network rm "$SMOKE_NETWORK" >/dev/null; fi
  if [[ "$SMOKE_ROOT" == "${SMOKE_PARENT}/pg-smoke."* && -d "$SMOKE_ROOT" ]]; then
    rm -r -- "$SMOKE_ROOT"
  fi
}
trap cleanup EXIT

mkdir "$SMOKE_ROOT/source" "$SMOKE_ROOT/backup"
mkdir -m 750 "$SMOKE_ROOT/media"
mkdir -m 700 "$SMOKE_ROOT/media/incomplete"
SMOKE_VOLUME_ROOT="$SMOKE_ROOT" node --input-type=module -e '
  import {writeFileSync} from "node:fs";import path from "node:path";
  writeFileSync(path.join(process.env.SMOKE_VOLUME_ROOT,"media/sentinel.mkv"),"synthetic media sentinel",{mode:0o640,flag:"wx"});
  writeFileSync(path.join(process.env.SMOKE_VOLUME_ROOT,"neighbor"),"synthetic neighbor sentinel",{mode:0o600,flag:"wx"});
'
volume_fingerprint() {
  SMOKE_VOLUME_ROOT="$SMOKE_ROOT" node --input-type=module -e '
    import {statSync,readFileSync} from "node:fs";import path from "node:path";import {createHash} from "node:crypto";
    console.log(JSON.stringify(["media","media/incomplete","media/sentinel.mkv","neighbor"].map(name=>{
      const file=path.join(process.env.SMOKE_VOLUME_ROOT,name),s=statSync(file);
      return {name,uid:s.uid,gid:s.gid,mode:s.mode,content:s.isFile()?createHash("sha256").update(readFileSync(file)).digest("hex"):null};
    })));
  '
}
VOLUME_BEFORE="$(volume_fingerprint)"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
  -subj "/CN=${PG_CONTAINER}" \
  -keyout "$SMOKE_ROOT/server.key" -out "$SMOKE_ROOT/server.crt" >/dev/null 2>&1
chmod 600 "$SMOKE_ROOT/server.key"

SMOKE_SOURCE="$SMOKE_ROOT/source/source.sqlite" SMOKE_VARIANT="$SOURCE_VARIANT" node --input-type=module -e '
  import { createSmokeSource } from "./scripts/postgresql-smoke-fixture.mjs";
  createSmokeSource(process.env.SMOKE_SOURCE, process.env.SMOKE_VARIANT);
'

docker network create --internal "$SMOKE_NETWORK" >/dev/null
SMOKE_NETWORK_CREATED=1
docker run --rm -d --name "$PG_CONTAINER" --network "$SMOKE_NETWORK" \
  -e POSTGRES_HOST_AUTH_METHOD=trust postgres:18-alpine >/dev/null
SMOKE_PG_STARTED=1

wait_for_pg() {
  for ((attempt = 0; attempt < 30; attempt++)); do
    if docker exec "$PG_CONTAINER" pg_isready -q -h 127.0.0.1 -U postgres; then return 0; fi
    sleep 0.5
  done
  echo "Disposable PostgreSQL TCP listener unavailable" >&2
  return 1
}
wait_for_pg
docker cp "$SMOKE_ROOT/server.key" "$PG_CONTAINER:/var/lib/postgresql/server.key"
docker cp "$SMOKE_ROOT/server.crt" "$PG_CONTAINER:/var/lib/postgresql/server.crt"
docker exec "$PG_CONTAINER" chown postgres:postgres \
  /var/lib/postgresql/server.key /var/lib/postgresql/server.crt
docker exec "$PG_CONTAINER" chmod 600 /var/lib/postgresql/server.key
docker exec -u postgres "$PG_CONTAINER" psql -v ON_ERROR_STOP=1 -U postgres -d postgres \
  -c "ALTER SYSTEM SET ssl = 'on'" \
  -c "ALTER SYSTEM SET ssl_cert_file = '/var/lib/postgresql/server.crt'" \
  -c "ALTER SYSTEM SET ssl_key_file = '/var/lib/postgresql/server.key'" >/dev/null
docker restart "$PG_CONTAINER" >/dev/null
wait_for_pg
if [[ "$(docker exec "$PG_CONTAINER" psql -h 127.0.0.1 -U postgres -d postgres -Atc \
  'SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()')" != "t" ]]; then
  echo "Disposable PostgreSQL TLS unavailable" >&2
  exit 1
fi

docker exec "$PG_CONTAINER" psql -v ON_ERROR_STOP=1 -U postgres -d postgres \
  -c 'CREATE ROLE pingufunk_smoke_import LOGIN' \
  -c 'CREATE ROLE pingufunk_smoke_runtime LOGIN' \
  -c 'CREATE ROLE pingufunk_smoke_ddl LOGIN' \
  -c 'CREATE DATABASE pingufunk_smoke OWNER pingufunk_smoke_ddl' >/dev/null

# Source integrity and empty-target checks precede every native DDL invocation.
snapshot_report="$(docker run --rm --user "$(id -u):$(id -g)" --entrypoint node \
  --mount "type=bind,src=${SMOKE_ROOT}/source,dst=/source,readonly" \
  --mount "type=bind,src=${SMOKE_ROOT}/backup,dst=/backup" \
  "$MIGRATOR_IMAGE" /app/scripts/postgresql-snapshot.mjs \
  /source/source.sqlite /backup/run)"
snapshot_hash="$(printf '%s' "$snapshot_report" | node -e '
  let input=""; process.stdin.on("data", chunk => input += chunk);
  process.stdin.on("end", () => process.stdout.write(JSON.parse(input).sha256));
')"
DDL_URL="postgresql://pingufunk_smoke_ddl@${PG_CONTAINER}/pingufunk_smoke?sslmode=require"
for attempt in 1 2; do
  prepare_report="$(DATABASE_URL="$DDL_URL" docker run --rm --user "$(id -u):$(id -g)" \
    --entrypoint node --network "$SMOKE_NETWORK" -e DATABASE_URL \
    --mount "type=bind,src=${SMOKE_ROOT}/backup,dst=/backup,readonly" \
    "$MIGRATOR_IMAGE" /app/scripts/postgresql-migration-cli.mjs prepare \
    --snapshot /backup/run/source.sqlite --sha256 "$snapshot_hash" \
    --database pingufunk_smoke --role pingufunk_smoke_ddl --host "$PG_CONTAINER" \
    --confirm-writers-stopped)"
  printf '%s' "$prepare_report" | SMOKE_PREPARE_ATTEMPT="$attempt" node -e '
    let s=""; process.stdin.on("data",c=>s+=c); process.stdin.on("end",()=>{
      const r=JSON.parse(s); if(r.action!=="prepare" || r.prepared!==(process.env.SMOKE_PREPARE_ATTEMPT==="1")) process.exit(1);
    });
  '
done
docker exec "$PG_CONTAINER" psql -v ON_ERROR_STOP=1 -U postgres -d pingufunk_smoke \
  -c 'GRANT CONNECT ON DATABASE pingufunk_smoke TO pingufunk_smoke_import, pingufunk_smoke_runtime' \
  -c 'GRANT USAGE ON SCHEMA public TO pingufunk_smoke_import, pingufunk_smoke_runtime' \
  -c 'GRANT SELECT ON TABLE "_prisma_migrations" TO pingufunk_smoke_import, pingufunk_smoke_runtime' \
  -c 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "TvdbSeries", "TvdbEpisode", "Download", "EnqueueIntent", "Config", "GeneratedRuleset", "TopicCategory", "TmdbMovie", "ArrSeries", "ArrEpisode", "ArrMovie", "SourceEnrichment", "ActivityEvent", "CatalogueItem", "CatalogueSyncState" TO pingufunk_smoke_import, pingufunk_smoke_runtime' \
  -c 'GRANT SELECT ON TABLE "MigrationCheckpoint" TO pingufunk_smoke_import' \
  -c 'GRANT SELECT, INSERT ON TABLE "MigrationCheckpoint" TO pingufunk_smoke_runtime' \
  -c 'GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO pingufunk_smoke_import, pingufunk_smoke_runtime' \
  >/dev/null

IMPORT_URL="postgresql://pingufunk_smoke_import@${PG_CONTAINER}/pingufunk_smoke?sslmode=require"
preflight_report="$(DATABASE_URL="$IMPORT_URL" docker run --rm --user "$(id -u):$(id -g)" \
  --entrypoint node --network "$SMOKE_NETWORK" -e DATABASE_URL \
  --mount "type=bind,src=${SMOKE_ROOT}/backup,dst=/backup,readonly" \
  "$MIGRATOR_IMAGE" /app/scripts/postgresql-preflight.mjs \
  /backup/run/source.sqlite pingufunk_smoke pingufunk_smoke_import "$PG_CONTAINER")"
printf '%s' "$preflight_report" | SMOKE_PREFLIGHT_VARIANT="$SOURCE_VARIANT" node -e '
  // The candidate must match the exact project pin, never merely the same major.
  const expectedClient=require("./package.json").dependencies["@prisma/client"];
  let input=""; process.stdin.on("data",chunk=>input+=chunk);
  process.stdin.on("end",()=>{
    const report=JSON.parse(input);
    if(report.version!==2 || !/^7\.\d+\.\d+$/.test(expectedClient) || report.prismaClient!==expectedClient ||
       Number(report.node.slice(1).split(".")[0])<26 ||
       report.target.schemaState!=="validated" || report.target.tls!==true ||
       Object.entries(report.source.counts).some(([model,value])=>value!==(model==="EnqueueIntent" && process.env.SMOKE_PREFLIGHT_VARIANT==="bootstrap" ? "0" : "1"))) process.exit(1);
  });
'
for action in import verify sequences; do
  action_args=()
  if [[ "$action" != "verify" ]]; then action_args+=(--confirm-writers-stopped); fi
  if [[ "$action" == "sequences" ]]; then action_args+=(--confirm-no-app-writes-since-import); fi
  # The private 0700 snapshot belongs to the same host UID as the snapshot
  # step; the disposable runner must keep that UID when reading its bind mount.
  DATABASE_URL="$IMPORT_URL" docker run --rm --user "$(id -u):$(id -g)" \
    --entrypoint node --network "$SMOKE_NETWORK" -e DATABASE_URL \
    --mount "type=bind,src=${SMOKE_ROOT}/backup,dst=/backup" \
    "$MIGRATOR_IMAGE" /app/scripts/postgresql-migration-cli.mjs "$action" \
    --snapshot /backup/run/source.sqlite --sha256 "$snapshot_hash" \
    --database pingufunk_smoke --role pingufunk_smoke_import --host "$PG_CONTAINER" \
    "${action_args[@]}" >/dev/null
done

RUNTIME_URL="postgresql://pingufunk_smoke_runtime@${PG_CONTAINER}/pingufunk_smoke?sslmode=require"
SMOKE_SECRET="$SMOKE_ROOT/runtime-secret" SMOKE_URL="$RUNTIME_URL" node --input-type=module -e '
  import {writeFileSync} from "node:fs";
  writeFileSync(process.env.SMOKE_SECRET,process.env.SMOKE_URL,{mode:0o600,flag:"wx"});
'
docker run -d --name "$APP_CONTAINER" \
  -e "PUID=$(id -u)" -e "PGID=$(id -g)" -e DOWNLOAD_FOLDER_PATH=/qa/media \
  --mount "type=bind,src=${SMOKE_ROOT}/media,dst=/qa/media,readonly" \
  --network "$SMOKE_NETWORK" -e DATABASE_URL_FILE=/run/secrets/database_url \
  --mount "type=bind,src=${SMOKE_ROOT}/runtime-secret,dst=/run/secrets/database_url,readonly" \
  "$RUNNER_IMAGE" >/dev/null
SMOKE_APP_STARTED=1
ready=0
# The application binds IPv4; BusyBox wget does not fall back from localhost's
# IPv6 address. Use the runtime's curl with the exact listener for every image.
for ((attempt = 0; attempt < 30; attempt++)); do
  if docker exec "$APP_CONTAINER" curl -fsS --max-time 5 'http://127.0.0.1:6767/api/download?mode=version' >/dev/null; then
    ready=1
    break
  fi
  sleep 0.5
done
if [[ "$ready" != "1" ]]; then
  echo "Disposable application maintenance start failed" >&2
  exit 1
fi
docker exec "$APP_CONTAINER" curl -fsS http://localhost:6767/api/settings?key=smoke \
  | node -e 'let s=""; process.stdin.on("data", c => s+=c); process.stdin.on("end",()=>{if(JSON.parse(s).value!=="source") process.exit(1)})'
if [[ "$(docker exec "$PG_CONTAINER" psql -U postgres -d pingufunk_smoke -Atc \
  'SELECT count(*) FROM "MigrationCheckpoint"')" != "0" ]]; then
  echo "Maintenance unexpectedly marked a PostgreSQL write" >&2
  exit 1
fi
docker exec "$APP_CONTAINER" curl -fsS http://localhost:6767/api/health \
  | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{const r=JSON.parse(s);if(!r.schema.ready||r.writesEnabled!==false||r.worker.state!=="disabled")process.exit(1)})'
docker exec "$APP_CONTAINER" curl -fsS http://localhost:6767/api/system \
  | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{const r=JSON.parse(s);if(!r.runtime?.schema?.ready||!r.version?.node)process.exit(1)})'
docker exec "$APP_CONTAINER" curl -fsS http://localhost:6767/api/inventory \
  | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{const r=JSON.parse(s);if(!Array.isArray(r.series)||!Array.isArray(r.movies))process.exit(1)})'
stop_app
[[ "$(volume_fingerprint)" == "$VOLUME_BEFORE" ]] || { echo 'PG maintenance changed download volume metadata' >&2; exit 1; }

if [[ -n "$SQLITE_ROLLBACK_IMAGE" ]]; then
  # The same full cutover rehearsal returns to its original source before the
  # first PG write. Preserve the source byte-for-byte; no target cleanup.
  source_hash="$(SMOKE_SOURCE="$SMOKE_ROOT/source/source.sqlite" node -e 'console.log(require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync(process.env.SMOKE_SOURCE)).digest("hex"))')"
  docker run -d --name "$APP_CONTAINER" --network none \
    -e "PUID=$(id -u)" -e "PGID=$(id -g)" -e PINGUFUNK_WRITES_ENABLED=0 \
    -e DATABASE_URL=file:/source/source.sqlite \
    --mount "type=bind,src=${SMOKE_ROOT}/source,dst=/source" "$SQLITE_ROLLBACK_IMAGE" >/dev/null
  SMOKE_APP_STARTED=1
  ready=0
  for ((attempt=0;attempt<30;attempt++)); do
    if docker exec "$APP_CONTAINER" curl -fsS 'http://localhost:6767/api/settings?key=smoke' \
      | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{if(JSON.parse(s).value!=="source")process.exit(1)})' 2>/dev/null; then ready=1; break; fi
    sleep 0.5
  done
  [[ "$ready" == 1 ]] || { echo "Original SQLite image rollback did not become ready" >&2; exit 1; }
  stop_app
  SMOKE_SOURCE="$SMOKE_ROOT/source/source.sqlite" EXPECTED_HASH="$source_hash" node -e 'if(require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync(process.env.SMOKE_SOURCE)).digest("hex")!==process.env.EXPECTED_HASH)process.exit(1)'
  [[ "$(docker exec "$PG_CONTAINER" psql -U postgres -d pingufunk_smoke -Atc 'SELECT count(*) FROM "MigrationCheckpoint"')" == 0 ]]
  echo "Immutable original SQLite rollback after PG maintenance passed with unchanged source and empty checkpoint"
fi

DATABASE_URL="$RUNTIME_URL" docker run -d --name "$APP_CONTAINER" \
  -e "PUID=$(id -u)" -e "PGID=$(id -g)" -e DOWNLOAD_FOLDER_PATH=/qa/media \
  --mount "type=bind,src=${SMOKE_ROOT}/media,dst=/qa/media" \
  --network "$SMOKE_NETWORK" -e DATABASE_URL -e PINGUFUNK_WRITES_ENABLED=1 \
  "$RUNNER_IMAGE" >/dev/null
SMOKE_APP_STARTED=1
ready=0
for ((attempt = 0; attempt < 30; attempt++)); do
  if docker exec "$APP_CONTAINER" curl -fsS --max-time 5 'http://127.0.0.1:6767/api/download?mode=version' >/dev/null; then
    ready=1
    break
  fi
  sleep 0.5
done
[[ "$ready" == 1 ]] || { echo "Disposable PG writer start failed" >&2; exit 1; }
docker exec "$APP_CONTAINER" test ! -e /app/prisma/data/rundfunkarr.db
docker exec "$APP_CONTAINER" curl -fsS -X POST -H 'Content-Type: application/json' \
  -d '{"key":"matching.movie.yearTolerance","value":"02"}' http://localhost:6767/api/settings \
  | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{const r=JSON.parse(s);if(r.success!==true||r.updated!==1||r.settings["matching.movie.yearTolerance"]!=="2")process.exit(1)})'
if [[ "$(docker exec "$PG_CONTAINER" psql -U postgres -d pingufunk_smoke -Atc \
  'SELECT count(*) FROM "MigrationCheckpoint" WHERE key = '\''first_application_write'\''' )" != "1" ]]; then
  echo "First application write checkpoint missing" >&2
  exit 1
fi
docker exec "$APP_CONTAINER" curl -fsS http://localhost:6767/api/health \
  | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{const r=JSON.parse(s);if(!r.schema.ready||r.writesEnabled!==true)process.exit(1)})'
stop_app
[[ "$(volume_fingerprint)" == "$VOLUME_BEFORE" ]] || { echo 'PG writer changed existing volume metadata' >&2; exit 1; }
DATABASE_URL="$RUNTIME_URL" docker run -d --name "$APP_CONTAINER" \
  -e "PUID=$(id -u)" -e "PGID=$(id -g)" -e DOWNLOAD_FOLDER_PATH=/qa/media \
  --mount "type=bind,src=${SMOKE_ROOT}/media,dst=/qa/media" \
  --network "$SMOKE_NETWORK" -e DATABASE_URL -e PINGUFUNK_WRITES_ENABLED=1 "$RUNNER_IMAGE" >/dev/null
SMOKE_APP_STARTED=1
ready=0
for ((attempt=0;attempt<30;attempt++)); do
  if docker exec "$APP_CONTAINER" curl -fsS http://localhost:6767/api/health >/dev/null 2>&1; then ready=1; break; fi
  sleep 0.5
done
[[ "$ready" == 1 ]] || { echo 'PG writer restart did not become ready' >&2; exit 1; }
[[ "$(volume_fingerprint)" == "$VOLUME_BEFORE" ]] || { echo 'PG restart changed existing volume metadata' >&2; exit 1; }

if [[ -n "$ROLLBACK_IMAGE" ]]; then
  stop_app
  # Exercise the current composite identity in the post-write state as well.
  docker exec "$PG_CONTAINER" psql -v ON_ERROR_STOP=1 -U pingufunk_smoke_runtime \
    -d pingufunk_smoke -c "INSERT INTO \"GeneratedRuleset\" (id,topic,\"tvdbId\",\"showName\",\"updatedAt\") SELECT 'smoke-second-rule',topic,8123,'Synthetic second',CURRENT_TIMESTAMP FROM \"GeneratedRuleset\" WHERE id='smoke-rule'" >/dev/null
  # No app writer runs during backup/readback/rollback. Hash all persisted
  # columns, not merely counts, without emitting any payload or connection URL.
  domain_fingerprint() {
    local database="$1"
    docker exec "$PG_CONTAINER" psql -v ON_ERROR_STOP=1 -U pingufunk_smoke_import \
      -d "$database" -Atc '
        SELECT jsonb_build_array(
          (SELECT jsonb_agg(t ORDER BY id) FROM "TvdbSeries" t),
          (SELECT jsonb_agg(t ORDER BY id) FROM "TvdbEpisode" t),
          (SELECT jsonb_agg(t ORDER BY id) FROM "Download" t),
          (SELECT jsonb_agg(t ORDER BY key) FROM "Config" t),
          (SELECT jsonb_agg(t ORDER BY id) FROM "GeneratedRuleset" t),
          (SELECT jsonb_agg(t ORDER BY id) FROM "TopicCategory" t),
          (SELECT jsonb_agg(t ORDER BY id) FROM "EnqueueIntent" t),
          (SELECT jsonb_agg(t ORDER BY "tmdbId") FROM "TmdbMovie" t),
          (SELECT jsonb_agg(t ORDER BY "tvdbId") FROM "ArrSeries" t),
          (SELECT jsonb_agg(t ORDER BY "sonarrEpisodeId") FROM "ArrEpisode" t),
          (SELECT jsonb_agg(t ORDER BY "tmdbId") FROM "ArrMovie" t),
          (SELECT jsonb_agg(t ORDER BY "urlHash") FROM "SourceEnrichment" t),
          (SELECT jsonb_agg(t ORDER BY id) FROM "ActivityEvent" t),
          (SELECT jsonb_agg(t ORDER BY id) FROM "CatalogueItem" t),
          (SELECT jsonb_agg(t ORDER BY key) FROM "CatalogueSyncState" t),
          (SELECT jsonb_agg(t ORDER BY key) FROM "MigrationCheckpoint" t)
        )' | node -e '
          const {createHash}=require("node:crypto"); const hash=createHash("sha256");
          process.stdin.on("data",chunk=>hash.update(chunk));
          process.stdin.on("end",()=>process.stdout.write(hash.digest("hex")));
        '
  }
  before_rollback="$(domain_fingerprint pingufunk_smoke)"
  umask 077
  docker exec "$PG_CONTAINER" pg_dump -U pingufunk_smoke_import -d pingufunk_smoke \
    --format=custom --no-owner --no-privileges > "$SMOKE_ROOT/backup/post-write.dump"
  test -s "$SMOKE_ROOT/backup/post-write.dump"
  docker exec "$PG_CONTAINER" psql -v ON_ERROR_STOP=1 -U postgres -d postgres \
    -c 'CREATE DATABASE pingufunk_smoke_restore' >/dev/null
  docker cp "$SMOKE_ROOT/backup/post-write.dump" "$PG_CONTAINER:/tmp/post-write.dump"
  docker exec "$PG_CONTAINER" pg_restore -U postgres -d pingufunk_smoke_restore \
    --exit-on-error --no-owner --no-privileges /tmp/post-write.dump
  docker exec "$PG_CONTAINER" psql -v ON_ERROR_STOP=1 -U postgres -d pingufunk_smoke_restore \
    -c 'GRANT CONNECT ON DATABASE pingufunk_smoke_restore TO pingufunk_smoke_import' \
    -c 'GRANT USAGE ON SCHEMA public TO pingufunk_smoke_import' \
    -c 'GRANT SELECT ON ALL TABLES IN SCHEMA public TO pingufunk_smoke_import' >/dev/null
  [[ "$(domain_fingerprint pingufunk_smoke_restore)" == "$before_rollback" ]] || {
    echo "Restored PostgreSQL backup differs from the post-write state" >&2; exit 1;
  }
  # The historical image is intentionally pinned. New append-only DDL makes
  # its strict schema/ledger gate incompatible: prove rejection, never bypass
  # the gate or restore a stale SQLite snapshot after PostgreSQL writes.
  if docker run --rm --network "$SMOKE_NETWORK" \
    -e DATABASE_URL_FILE=/run/secrets/database_url \
    --mount "type=bind,src=${SMOKE_ROOT}/runtime-secret,dst=/run/secrets/database_url,readonly" \
    --entrypoint node "$ROLLBACK_IMAGE" /app/scripts/check-database-schema.mjs >/dev/null 2>&1; then
    echo 'Historical rollback image unexpectedly accepted newer schema' >&2; exit 1;
  fi
  COMPATIBLE_MAINTENANCE_IMAGE="$(docker image inspect "$RUNNER_IMAGE" --format '{{.Id}}')"
  docker run -d --name "$APP_CONTAINER" --network "$SMOKE_NETWORK" \
    -e PINGUFUNK_WRITES_ENABLED=0 \
    -e DATABASE_URL_FILE=/run/secrets/database_url \
    --mount "type=bind,src=${SMOKE_ROOT}/runtime-secret,dst=/run/secrets/database_url,readonly" \
    "$COMPATIBLE_MAINTENANCE_IMAGE" >/dev/null
  SMOKE_APP_STARTED=1
  ready=0
  for ((attempt = 0; attempt < 30; attempt++)); do
    if docker exec "$APP_CONTAINER" curl -fsS --max-time 5 'http://127.0.0.1:6767/api/download?mode=version' >/dev/null; then ready=1; break; fi
    sleep 0.5
  done
  [[ "$ready" == 1 ]] || { echo "PG-compatible rollback image did not become ready" >&2; exit 1; }
  docker exec "$APP_CONTAINER" curl -fsS http://localhost:6767/api/settings?key=smoke \
    | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{if(JSON.parse(s).value!=="source")process.exit(1)})'
  docker exec "$APP_CONTAINER" curl -fsS http://localhost:6767/api/settings?key=matching.movie.yearTolerance \
    | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{if(JSON.parse(s).value!=="2")process.exit(1)})'
  docker exec "$APP_CONTAINER" curl -fsS http://localhost:6767/api/download?mode=history \
    | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{if(!JSON.parse(s).history.slots.some(x=>x.nzo_id==="smoke-download"))process.exit(1)})'
  docker exec "$APP_CONTAINER" test ! -e /app/prisma/data/rundfunkarr.db
  docker exec "$APP_CONTAINER" curl -fsS http://localhost:6767/api/rulesets \
    | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{const rows=JSON.parse(s);if(!["smoke-rule","smoke-second-rule"].every(id=>rows.some(row=>row.id===id)))process.exit(1)})'
  [[ "$(domain_fingerprint pingufunk_smoke)" == "$before_rollback" ]] || {
    echo "Rollback maintenance reads changed PostgreSQL data" >&2; exit 1;
  }
  echo "Disposable post-write backup restore, incompatible old-image rejection and compatible maintenance rollback passed"
fi
echo "Disposable TLS container migration, maintenance read and first-write checkpoint passed"
