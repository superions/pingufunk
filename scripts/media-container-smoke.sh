#!/usr/bin/env bash
set -euo pipefail

# Synthetic media and owned disposable backends only, never broadcaster/Arr traffic.
RUNNER_IMAGE="${PINGUFUNK_SMOKE_RUNNER_IMAGE:-pingufunk-p09-runtime-qa}"
MIGRATOR_IMAGE="${PINGUFUNK_SMOKE_MIGRATOR_IMAGE:-pingufunk-p09-migrator-qa}"
MEDIA_QA_ID="${RANDOM}-${RANDOM}"
PG_CONTAINER="pingufunk-media-pg-${MEDIA_QA_ID}"
QA_NETWORK="pingufunk-media-net-${MEDIA_QA_ID}"
QA_PARENT="$(pwd)/downloads"
mkdir -p "$QA_PARENT"
QA_ROOT="$(mktemp -d "${QA_PARENT}/media-smoke.XXXXXXXX")"
PG_STARTED=0
NETWORK_CREATED=0
CHILD_PIDS=()

providers=(sqlite postgresql)
if [[ -n "${PINGUFUNK_MEDIA_QA_PROVIDER:-}" ]]; then
  case "$PINGUFUNK_MEDIA_QA_PROVIDER" in
    sqlite|postgresql) providers=("$PINGUFUNK_MEDIA_QA_PROVIDER") ;;
    *) echo "Unsupported disposable media provider" >&2; exit 1 ;;
  esac
fi

needs_pg=0
for provider in "${providers[@]}"; do
  if [[ "$provider" == postgresql ]]; then needs_pg=1; fi
done

cleanup() {
  if [[ "${#CHILD_PIDS[@]}" -gt 0 ]]; then
    kill -TERM "${CHILD_PIDS[@]}" 2>/dev/null || true
    wait "${CHILD_PIDS[@]}" 2>/dev/null || true
  fi
  for provider in "${providers[@]}"; do
    local app="pingufunk-media-app-${MEDIA_QA_ID}-${provider}"
    if docker container inspect "$app" >/dev/null 2>&1; then
      docker stop --time 5 "$app" >/dev/null 2>&1 || true
      docker rm -f "$app" >/dev/null 2>&1 || true
    fi
  done
  if [[ "$PG_STARTED" == 1 ]]; then
    if [[ "$(docker inspect --format '{{.State.Paused}}' "$PG_CONTAINER" 2>/dev/null || true)" == true ]]; then
      docker unpause "$PG_CONTAINER" >/dev/null 2>&1 || true
    fi
    docker stop --time 5 "$PG_CONTAINER" >/dev/null 2>&1 || true
    docker rm -f --volumes "$PG_CONTAINER" >/dev/null 2>&1 || true
  fi
  if [[ "$NETWORK_CREATED" == 1 ]]; then docker network rm "$QA_NETWORK" >/dev/null 2>&1 || true; fi
  if [[ "$QA_ROOT" == "${QA_PARENT}/media-smoke."* && -d "$QA_ROOT" ]]; then rm -rf -- "$QA_ROOT"; fi
}
trap cleanup EXIT

if [[ "$needs_pg" == 1 ]]; then
  docker network create --internal "$QA_NETWORK" >/dev/null
  NETWORK_CREATED=1
  pg_options=()
  if [[ "${PINGUFUNK_MEDIA_QA_TRACE:-}" == 1 ]]; then pg_options=(postgres -c log_statement=all); fi
  docker run -d --name "$PG_CONTAINER" --network "$QA_NETWORK" --label "pingufunk.media-qa.owner=$MEDIA_QA_ID" -e POSTGRES_HOST_AUTH_METHOD=trust postgres:18-alpine "${pg_options[@]}" >/dev/null
  PG_STARTED=1
  ready=0
  for ((attempt=0;attempt<60;attempt++)); do
    if docker exec "$PG_CONTAINER" pg_isready -q -h 127.0.0.1 -U postgres; then ready=1; break; fi
    sleep 0.5
  done
  [[ "$ready" == 1 ]]
  docker exec "$PG_CONTAINER" psql -v ON_ERROR_STOP=1 -U postgres -d postgres \
    -c 'CREATE ROLE pingufunk_media_qa LOGIN' -c 'CREATE DATABASE pingufunk_media_qa OWNER pingufunk_media_qa' >/dev/null
fi

run_provider() {
  local provider="$1"
  local app_container="pingufunk-media-app-${MEDIA_QA_ID}-${provider}"
  local qa_url qa_transport
  mkdir -p "$QA_ROOT/$provider"
  if [[ "$provider" == sqlite ]]; then
    qa_url=file:/qa/database.sqlite
    qa_transport=none
  else
    qa_url="postgresql://pingufunk_media_qa@${PG_CONTAINER}/pingufunk_media_qa?connect_timeout=1&pool_timeout=1&socket_timeout=1"
    qa_transport="$QA_NETWORK"
  fi
  DATABASE_URL="$qa_url" docker run --rm --network "$qa_transport" --user "$(id -u):$(id -g)" \
    -e DATABASE_URL -e "DATABASE_PROVIDER=$provider" \
    --mount "type=bind,src=${QA_ROOT}/${provider},dst=/qa" --entrypoint node "$MIGRATOR_IMAGE" /app/scripts/database-migrate.mjs >/dev/null
  # Fixtures are generated inside the new container before Next enumerates public files.
  # This static media is loopback-only and disappears with this exact test container.
  DATABASE_URL="$qa_url" docker run -d --name "$app_container" --network "$qa_transport" \
    --label "pingufunk.media-qa.owner=$MEDIA_QA_ID" \
    -e DATABASE_URL -e "DATABASE_PROVIDER=$provider" -e PINGUFUNK_WRITES_ENABLED=1 \
    -e PINGUFUNK_PUBLIC_URL=http://127.0.0.1:6767 \
    -e "PINGUFUNK_MEDIA_QA_OWNER=$MEDIA_QA_ID" \
    -e NODE_OPTIONS='--import /qa/provider.mjs' \
    -e "PUID=$(id -u)" -e "PGID=$(id -g)" \
    --mount "type=bind,src=${QA_ROOT}/${provider},dst=/qa" \
    --mount "type=bind,src=$(pwd)/scripts/media-container-provider.mjs,dst=/qa/provider.mjs,readonly" \
    --entrypoint /bin/sh "$RUNNER_IMAGE" -ec '
      mkdir -p /app/public/pingufunk-media-qa
      ffmpeg -y -v error -f lavfi -i testsrc2=size=320x180:rate=25 -f lavfi -i sine=frequency=440:sample_rate=48000 -t 2 -c:v libx264 -preset ultrafast -c:a aac /app/public/pingufunk-media-qa/valid.mp4 & p1=$!
      ffmpeg -y -v error -f lavfi -i testsrc2=size=320x180:rate=1 -f lavfi -i sine=frequency=440:sample_rate=48000 -t 5 -c:v libx264 -preset ultrafast -c:a aac /app/public/pingufunk-media-qa/slow-mux.mp4 & p2=$!
      ffmpeg -y -v error -f lavfi -i color=size=1280x720:rate=1 -f lavfi -i sine=frequency=440:sample_rate=48000 -t 2 -c:v libx264 -preset ultrafast -c:a aac /app/public/pingufunk-media-qa/720p.mp4 & p3=$!
      wait "$p1"
      wait "$p2"
      wait "$p3"
      ffmpeg -y -v error -i /app/public/pingufunk-media-qa/valid.mp4 -map 0 -c copy -metadata:s:a:0 language=eng /app/public/pingufunk-media-qa/audio-label.mp4 & p4=$!
      ffmpeg -y -v error -i /app/public/pingufunk-media-qa/valid.mp4 -an -c:v copy /app/public/pingufunk-media-qa/no-audio.mp4 & p5=$!
      ffmpeg -y -v error -i /app/public/pingufunk-media-qa/valid.mp4 -c copy -hls_time 1 -hls_list_size 0 /app/public/pingufunk-media-qa/stream.m3u8 & p6=$!
      wait "$p4"
      wait "$p5"
      wait "$p6"
      node -e '\''const fs=require("node:fs");fs.writeFileSync("/app/public/pingufunk-media-qa/invalid.mp4","<!doctype html><title>Synthetic error</title>");const file=fs.readFileSync("/app/public/pingufunk-media-qa/valid.mp4");fs.writeFileSync("/app/public/pingufunk-media-qa/truncated.mp4",file.subarray(0,Math.floor(file.length/2)));const p="/app/ffmpeg/ffmpeg",s="#!/bin/sh\nif [ -f /tmp/slow-next-mux ]; then mv /tmp/slow-next-mux /tmp/media-mux-ready; exec /usr/bin/ffmpeg -re \"$@\"; fi\nexec /usr/bin/ffmpeg \"$@\"\n";if(fs.lstatSync(p).isSymbolicLink()){if(fs.readlinkSync(p)!=="/usr/bin/ffmpeg")throw Error("Unexpected fixture tool");fs.unlinkSync(p);fs.writeFileSync(p,s,{mode:0o755,flag:"wx"});}else if(!fs.lstatSync(p).isFile()||fs.readFileSync(p,"utf8")!==s)throw Error("Unexpected fixture wrapper")'\''
      exec /entrypoint.sh node server.js
    ' >/dev/null
  local ready=0
  for ((attempt=0;attempt<60;attempt++)); do
    if docker exec "$app_container" curl -fsS 'http://localhost:6767/api/download?mode=version' >/dev/null 2>&1; then ready=1; break; fi
    sleep 0.5
  done
  [[ "$ready" == 1 ]]
  PINGUFUNK_SMOKE_MIGRATOR_IMAGE="$MIGRATOR_IMAGE" \
    PINGUFUNK_MEDIA_QA_OWNER="$MEDIA_QA_ID" \
    PINGUFUNK_MEDIA_QA_PG_CONTAINER="$([[ "$provider" == postgresql ]] && echo "$PG_CONTAINER" || true)" \
    node scripts/media-container-contract.mjs "$app_container"
  docker stop --time 5 "$app_container" >/dev/null
  docker rm "$app_container" >/dev/null
  echo "Disposable $provider media consumer gate passed"
}

if [[ "${#providers[@]}" -eq 1 ]]; then
  run_provider "${providers[0]}"
else
  logs=()
  for provider in "${providers[@]}"; do
    log_file="${QA_ROOT}/${provider}.log"
    logs+=("$log_file")
    run_provider "$provider" >"$log_file" 2>&1 &
    CHILD_PIDS+=($!)
  done
  status=0
  for i in "${!CHILD_PIDS[@]}"; do
    if ! wait "${CHILD_PIDS[$i]}"; then status=1; fi
    cat "${logs[$i]}"
  done
  CHILD_PIDS=()
  exit "$status"
fi
