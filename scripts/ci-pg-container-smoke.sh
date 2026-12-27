#!/usr/bin/env bash
set -euo pipefail

# Compact packaged runner container boot against disposable TLS PostgreSQL 18 with
# PINGUFUNK_AUTO_MIGRATE=1: verifies /api/health?mode=ready, /api/system database.provider,
# compact CatalogueItem md5 indexes + fillfactor, Newznab caps, restart persistence & SIGTERM (143).
RUNNER_IMAGE="${PINGUFUNK_SMOKE_RUNNER_IMAGE:-pingufunk-smoke-runner}"
SMOKE_ID="${RANDOM}-${RANDOM}"
PG_CONTAINER="pingufunk-pg-boot-pg-${SMOKE_ID}"
APP_CONTAINER="pingufunk-pg-boot-app-${SMOKE_ID}"
SMOKE_NETWORK="pingufunk-pg-boot-net-${SMOKE_ID}"
SMOKE_PARENT="$(pwd)/downloads"
mkdir -p "$SMOKE_PARENT"
SMOKE_ROOT="$(mktemp -d "${SMOKE_PARENT}/pg-boot-smoke.XXXXXXXX")"
chmod 700 "$SMOKE_ROOT"
PG_STARTED=0
APP_STARTED=0
NETWORK_CREATED=0

cleanup() {
  if [[ "$APP_STARTED" == 1 ]] || docker container inspect "$APP_CONTAINER" >/dev/null 2>&1; then
    docker stop --time 5 "$APP_CONTAINER" >/dev/null 2>&1 || true
    docker rm -fv "$APP_CONTAINER" >/dev/null 2>&1 || true
  fi
  if [[ "$PG_STARTED" == 1 ]] || docker container inspect "$PG_CONTAINER" >/dev/null 2>&1; then
    docker stop --time 5 "$PG_CONTAINER" >/dev/null 2>&1 || true
    docker rm -fv "$PG_CONTAINER" >/dev/null 2>&1 || true
  fi
  if [[ "$NETWORK_CREATED" == 1 ]]; then
    docker network rm "$SMOKE_NETWORK" >/dev/null 2>&1 || true
  fi
  if [[ "$SMOKE_ROOT" == "${SMOKE_PARENT}/pg-boot-smoke."* && -d "$SMOKE_ROOT" ]]; then
    rm -rf -- "$SMOKE_ROOT"
  fi
}
trap cleanup EXIT

openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
  -subj "/CN=${PG_CONTAINER}" \
  -keyout "$SMOKE_ROOT/server.key" -out "$SMOKE_ROOT/server.crt" >/dev/null 2>&1
chmod 600 "$SMOKE_ROOT/server.key"

docker network create --internal "$SMOKE_NETWORK" >/dev/null
NETWORK_CREATED=1

docker run -d --name "$PG_CONTAINER" --network "$SMOKE_NETWORK" \
  -e POSTGRES_USER=pingufunk_smoke \
  -e POSTGRES_PASSWORD=pingufunk_smoke_pass \
  -e POSTGRES_DB=pingufunk_smoke \
  postgres:18-alpine >/dev/null
PG_STARTED=1

wait_for_pg() {
  for ((attempt = 0; attempt < 30; attempt++)); do
    if docker exec "$PG_CONTAINER" pg_isready -q -h 127.0.0.1 -U pingufunk_smoke -d pingufunk_smoke; then
      return 0
    fi
    sleep 0.5
  done
  echo "Disposable PostgreSQL 18 listener unavailable" >&2
  return 1
}
wait_for_pg

docker cp "$SMOKE_ROOT/server.key" "$PG_CONTAINER:/var/lib/postgresql/server.key"
docker cp "$SMOKE_ROOT/server.crt" "$PG_CONTAINER:/var/lib/postgresql/server.crt"
docker exec "$PG_CONTAINER" chown postgres:postgres \
  /var/lib/postgresql/server.key /var/lib/postgresql/server.crt
docker exec "$PG_CONTAINER" chmod 600 /var/lib/postgresql/server.key
docker exec -u postgres "$PG_CONTAINER" psql -v ON_ERROR_STOP=1 -U pingufunk_smoke -d pingufunk_smoke \
  -c "ALTER SYSTEM SET ssl = 'on'" \
  -c "ALTER SYSTEM SET ssl_cert_file = '/var/lib/postgresql/server.crt'" \
  -c "ALTER SYSTEM SET ssl_key_file = '/var/lib/postgresql/server.key'" >/dev/null
docker restart "$PG_CONTAINER" >/dev/null
wait_for_pg

if [[ "$(docker exec "$PG_CONTAINER" psql -h 127.0.0.1 -U pingufunk_smoke -d pingufunk_smoke -Atc \
  'SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()')" != "t" ]]; then
  echo "Disposable PostgreSQL 18 TLS unavailable" >&2
  exit 1
fi

DATABASE_URL="postgresql://pingufunk_smoke:pingufunk_smoke_pass@${PG_CONTAINER}:5432/pingufunk_smoke?sslmode=require" \
  docker run -d --name "$APP_CONTAINER" --network "$SMOKE_NETWORK" \
  -e DATABASE_URL \
  -e DATABASE_PROVIDER=postgresql \
  -e PINGUFUNK_AUTO_MIGRATE=1 \
  -e PINGUFUNK_WRITES_ENABLED=1 \
  -e PINGUFUNK_PUBLIC_URL=http://127.0.0.1:6767 \
  -e "PUID=$(id -u)" -e "PGID=$(id -g)" \
  "$RUNNER_IMAGE" >/dev/null
APP_STARTED=1

node --input-type=module - "$APP_CONTAINER" "$PG_CONTAINER" <<'NODE'
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const appContainer = process.argv[2];
const pgContainer = process.argv[3];

function run(args, input) {
  const result = spawnSync("docker", args, {
    input,
    encoding: "utf8",
    timeout: args[0] === "stop" || args[0] === "restart" ? 25_000 : 10_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`PG container smoke command failed (${args[0]}: exit ${result.status ?? "err"})`);
  }
  return result.stdout;
}

function curl(url, body) {
  const args = ["exec", ...(body === undefined ? [] : ["-i"]), appContainer, "curl", "-fsS", "--max-time", "5"];
  if (body !== undefined) {
    args.push(
      "-X",
      "POST",
      "-H",
      "Content-Type: application/json",
      "-H",
      "Origin: http://localhost:6767",
      "-H",
      "Host: localhost:6767",
      "--data-binary",
      "@-"
    );
  }
  return run([...args, url], body);
}

async function waitReady(timeoutMs = 40_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const payload = JSON.parse(curl("http://localhost:6767/api/health?mode=ready"));
      if (payload?.liveness === "alive" && payload?.schema?.ready === true) return payload;
    } catch {
      await delay(250);
    }
  }
  throw new Error("PG container smoke app did not become ready");
}

// 1. First boot readiness via PINGUFUNK_AUTO_MIGRATE=1 over TLS (sslmode=require)
const health = await waitReady();
if (health.writesEnabled !== true) {
  throw new Error("PG container smoke expected writesEnabled=true");
}

// 2. /api/system must report database.provider === "postgresql" without leaking secrets
const system = JSON.parse(curl("http://localhost:6767/api/system"));
if (system?.database?.provider !== "postgresql") {
  throw new Error(`PG container smoke expected database.provider=postgresql, got ${system?.database?.provider}`);
}

// 3. Verify compact CatalogueItem md5 indexes and fillfactor=80 landed cleanly
const pgIndexCheck = run([
  "exec",
  pgContainer,
  "psql",
  "-U",
  "pingufunk_smoke",
  "-d",
  "pingufunk_smoke",
  "-Atc",
  `SELECT count(*) FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'CatalogueItem' AND indexname IN ('CatalogueItem_url_video_hd_md5_idx', 'CatalogueItem_url_video_md5_idx', 'CatalogueItem_url_video_low_md5_idx')`,
]).trim();
if (pgIndexCheck !== "3") {
  throw new Error(`Expected 3 compact md5 CatalogueItem indexes, found ${pgIndexCheck}`);
}
const reloptions = run([
  "exec",
  pgContainer,
  "psql",
  "-U",
  "pingufunk_smoke",
  "-d",
  "pingufunk_smoke",
  "-Atc",
  `SELECT COALESCE(array_to_string(reloptions, ','), '') FROM pg_class WHERE relname = 'CatalogueItem'`,
]).trim();
if (!reloptions.includes("fillfactor=80")) {
  throw new Error(`Expected CatalogueItem fillfactor=80, got "${reloptions}"`);
}

// 4. Newznab capabilities check
const capsXml = curl("http://localhost:6767/api/newznab?t=caps");
if (!capsXml.includes('id="2000"') || !capsXml.includes('id="5000"')) {
  throw new Error("PG container smoke Newznab caps missing 2000/5000");
}

// 5. Persist a setting, restart container (proves idempotent second-boot auto-migrate), verify persistence
curl("http://localhost:6767/api/settings", JSON.stringify({ "download.quality": "1080p" }));
run(["restart", appContainer]);
await waitReady();
const persisted = JSON.parse(curl("http://localhost:6767/api/settings?key=download.quality"));
if (persisted?.value !== "1080p") {
  throw new Error(`PG container smoke restart lost persisted setting: ${JSON.stringify(persisted)}`);
}
const systemAfterRestart = JSON.parse(curl("http://localhost:6767/api/system"));
if (systemAfterRestart?.database?.provider !== "postgresql") {
  throw new Error("PG container smoke lost database.provider=postgresql after restart");
}

// 6. Controlled SIGTERM exit
run(["stop", "--time", "15", appContainer]);
if (run(["inspect", "--format", "{{.State.ExitCode}}", appContainer]).trim() !== "143") {
  throw new Error("PG container smoke did not exit cleanly with SIGTERM (143)");
}
console.log(
  "PG 18 TLS container boot (PINGUFUNK_AUTO_MIGRATE=1), /api/system provider, md5/fillfactor schema, caps, restart persistence and SIGTERM gate passed"
);
NODE
