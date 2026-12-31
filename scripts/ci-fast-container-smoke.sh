#!/usr/bin/env bash
set -euo pipefail

# Fast (~6s) packaged container boot (with built-in PINGUFUNK_AUTO_MIGRATE=true),
# Newznab XML/NZB, real MP4 download, restart persistence and controlled SIGTERM smoke.
RUNNER_IMAGE="${PINGUFUNK_SMOKE_RUNNER_IMAGE:-pingufunk-smoke-runner}"
MEDIA_QA_ID="${RANDOM}-${RANDOM}"
APP_CONTAINER="pingufunk-fast-smoke-${MEDIA_QA_ID}"
RO_SUEXEC_CONTAINER="pingufunk-ro-suexec-${MEDIA_QA_ID}"
RO_NONROOT_CONTAINER="pingufunk-ro-nonroot-${MEDIA_QA_ID}"
QA_PARENT="$(pwd)/downloads"
mkdir -p "$QA_PARENT"
QA_ROOT="$(mktemp -d "${QA_PARENT}/fast-smoke.XXXXXXXX")"
APP_STARTED=0

cleanup() {
  for cname in "$APP_CONTAINER" "$RO_SUEXEC_CONTAINER" "$RO_NONROOT_CONTAINER"; do
    if docker container inspect "$cname" >/dev/null 2>&1; then
      docker stop --time 5 "$cname" >/dev/null 2>&1 || true
      docker rm -f "$cname" >/dev/null 2>&1 || true
    fi
  done
  if [[ "$QA_ROOT" == "${QA_PARENT}/fast-smoke."* && -d "$QA_ROOT" ]]; then
    rm -rf -- "$QA_ROOT"
  fi
}
trap cleanup EXIT

# 0. Verify container image hygiene: no shadow/tar packages and zero setuid/setgid binaries.
docker run --rm --network none --entrypoint /bin/sh "$RUNNER_IMAGE" -ec '
  if apk info -e shadow >/dev/null 2>&1; then
    echo "Forbidden package shadow present in runner image" >&2
    exit 1
  fi
  if apk info -e tar >/dev/null 2>&1; then
    echo "Forbidden package tar present in runner image" >&2
    exit 1
  fi
  setuid_bins="$(find / -xdev -type f \( -perm -4000 -o -perm -2000 \) 2>/dev/null || true)"
  if [ -n "$setuid_bins" ]; then
    echo "Forbidden setuid/setgid binaries found in runner image:" >&2
    echo "$setuid_bins" >&2
    exit 1
  fi
'

# 0b. Hardened read_only: true rootfs smokes (both PUID/PGID numeric su-exec & direct --user).
run_readonly_smoke() {
  local mode="$1"
  local cname="$2"
  local subroot="${QA_ROOT}/ro-${mode}"
  mkdir -p "${subroot}/data" "${subroot}/downloads"
  local -a extra_flags=()
  if [[ "$mode" == "suexec" ]]; then
    extra_flags=(
      --cap-drop ALL
      --cap-add SETUID --cap-add SETGID --cap-add CHOWN --cap-add DAC_OVERRIDE
      -e "PUID=$(id -u)" -e "PGID=$(id -g)"
    )
  else
    extra_flags=(
      --user "$(id -u):$(id -g)"
      --cap-drop ALL
    )
  fi
  docker run -d --name "$cname" --network none \
    --read-only \
    --tmpfs /tmp:exec,nosuid,nodev,size=128m \
    --security-opt no-new-privileges:true \
    "${extra_flags[@]}" \
    -e "DATABASE_URL=file:/qa/data/rundfunkarr.db" \
    -e DATABASE_PROVIDER=sqlite \
    -e DOWNLOAD_FOLDER_PATH=/qa/downloads \
    -e PINGUFUNK_AUTO_MIGRATE=1 \
    -e PINGUFUNK_WRITES_ENABLED=1 \
    --mount "type=bind,src=${subroot},dst=/qa" \
    "$RUNNER_IMAGE" >/dev/null

  local ok=0
  for ((attempt = 0; attempt < 40; attempt++)); do
    if docker exec "$cname" curl -fsS --max-time 5 http://localhost:6767/api/health?mode=ready >/dev/null 2>&1; then
      ok=1
      break
    fi
    sleep 0.25
  done
  if [[ "$ok" != 1 ]]; then
    echo "Read-only container smoke (${mode}) did not become ready" >&2
    docker logs "$cname" >&2 || true
    exit 1
  fi
  # Online SQLite backup and yt-dlp must both work under read_only: true via /tmp.
  docker exec "$cname" sh -ec '
    test "$HOME" = "/tmp"
    test "$TMPDIR" = "/tmp"
    yt-dlp --version >/dev/null
    curl -fsS --max-time 5 http://localhost:6767/api/system/backup -o /tmp/ro-backup.sqlite
    head -c 15 /tmp/ro-backup.sqlite | grep -qx "SQLite format 3"
    rm -f /tmp/ro-backup.sqlite
  '
  docker stop --time 15 "$cname" >/dev/null
  if [[ "$(docker inspect --format '{{.State.ExitCode}}' "$cname")" != "143" ]]; then
    echo "Read-only container smoke (${mode}) did not exit cleanly with SIGTERM (143)" >&2
    exit 1
  fi
  docker rm -f "$cname" >/dev/null
}

run_readonly_smoke suexec "$RO_SUEXEC_CONTAINER"
run_readonly_smoke nonroot "$RO_NONROOT_CONTAINER"
echo "Image hygiene (no shadow/tar/setuid) and read_only: true smokes (su-exec & --user) passed"

DATABASE_URL="file:/qa/database.sqlite" docker run -d --name "$APP_CONTAINER" --network none \
  --label "pingufunk.media-qa.owner=$MEDIA_QA_ID" \
  -e DATABASE_URL -e DATABASE_PROVIDER=sqlite -e PINGUFUNK_AUTO_MIGRATE=true \
  -e PINGUFUNK_WRITES_ENABLED=1 \
  -e PINGUFUNK_PUBLIC_URL=http://127.0.0.1:6767 \
  -e "PINGUFUNK_MEDIA_QA_OWNER=$MEDIA_QA_ID" \
  -e NODE_OPTIONS='--import /qa/provider.mjs' \
  -e "PUID=$(id -u)" -e "PGID=$(id -g)" \
  --mount "type=bind,src=${QA_ROOT},dst=/qa" \
  --mount "type=bind,src=$(pwd)/scripts/media-container-provider.mjs,dst=/qa/provider.mjs,readonly" \
  --entrypoint /bin/sh "$RUNNER_IMAGE" -ec '
    mkdir -p /app/public/pingufunk-media-qa
    ffmpeg -y -v error -f lavfi -i testsrc2=size=320x180:rate=10 -f lavfi -i sine=frequency=440:sample_rate=48000 -t 2 -c:v libx264 -preset ultrafast -c:a aac /app/public/pingufunk-media-qa/valid.mp4
    exec /entrypoint.sh node server.js
  ' >/dev/null
APP_STARTED=1

PINGUFUNK_MEDIA_QA_OWNER="$MEDIA_QA_ID" \
  node --input-type=module - "$APP_CONTAINER" <<'NODE'
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const container = process.argv[2];

function run(args, input) {
  const result = spawnSync("docker", args, {
    input,
    encoding: "utf8",
    timeout: args[0] === "stop" ? 20_000 : 10_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`Fast container smoke command failed (${args[0]}: exit ${result.status ?? "err"})`);
  }
  return result.stdout;
}

function curl(url, body) {
  const args = ["exec", ...(body === undefined ? [] : ["-i"]), container, "curl", "-fsS", "--max-time", "5"];
  if (body !== undefined) args.push("-X", "POST", "--data-binary", "@-");
  return run([...args, url], body);
}

async function waitReady(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      curl("http://localhost:6767/api/download?mode=version");
      return;
    } catch {
      await delay(250);
    }
  }
  throw new Error("Fast container smoke app did not become ready");
}

function decodeXmlEntities(value) {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'");
}

async function extractCapsAndEnclosure(capsXml, rssXml) {
  try {
    const { XMLParser } = await import("fast-xml-parser");
    const parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: "@_",
      textNodeName: "#text",
      parseTagValue: false,
      parseAttributeValue: false,
      isArray: (_tagName, jpath) =>
        jpath === "rss.channel.item" ||
        jpath === "caps.categories.category",
    });
    const caps = parser.parse(capsXml);
    const rss = parser.parse(rssXml);
    return {
      categoryIds: (caps.caps?.categories?.category ?? []).map((c) => c["@_id"]),
      nzbUrl: rss.rss?.channel?.item?.[0]?.enclosure?.["@_url"] ?? null,
    };
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    const categoryIds = [...capsXml.matchAll(/<category\b[^>]*\bid="(\d+)"/g)].map((m) => m[1]);
    const encMatch = /<enclosure\b[^>]*\burl="([^"]+)"/.exec(rssXml);
    return {
      categoryIds,
      nzbUrl: encMatch ? decodeXmlEntities(encMatch[1]) : null,
    };
  }
}

await waitReady();

// 1. Health readiness (proves built-in PINGUFUNK_AUTO_MIGRATE bootstrapped & validated SQLite)
const health = JSON.parse(curl("http://localhost:6767/api/health?mode=ready"));
if (!health || health.liveness !== "alive" || health.schema?.ready !== true || health.writesEnabled !== true) {
  throw new Error("Fast smoke readiness payload mismatch");
}

// 2. Newznab caps & search -> NZB
const capsXml = curl("http://localhost:6767/api/newznab?t=caps");
curl(
  "http://localhost:6767/api/settings",
  JSON.stringify({ "matching.minDuration": "0", "download.quality": "all", "download.convertToMkv": "false" })
);
const rssXml = curl("http://localhost:6767/api/newznab?t=search&q=Synthetic&limit=1");
const { categoryIds, nzbUrl } = await extractCapsAndEnclosure(capsXml, rssXml);
if (!categoryIds.includes("2000") || !categoryIds.includes("5000")) {
  throw new Error("Fast smoke Newznab caps missing 2000/5000");
}
if (!nzbUrl) throw new Error("Fast smoke Newznab search missing enclosure");
const nzbBody = curl(nzbUrl);

// 3. Real MP4 download through SAB API
const added = JSON.parse(curl("http://localhost:6767/api/download?mode=addfile&cat=sonarr", nzbBody));
if (added.status !== true || added.nzo_ids?.length !== 1) {
  throw new Error("Fast smoke SAB enqueue failed");
}
const id = added.nzo_ids[0];
const deadline = Date.now() + 25_000;
let slot;
while (Date.now() < deadline) {
  const history = JSON.parse(curl("http://localhost:6767/api/download?mode=history&limit=10")).history.slots;
  slot = history.find((entry) => entry.nzo_id === id);
  if (slot) break;
  await delay(150);
}
if (!slot || slot.status !== "Completed" || !slot.storage) {
  throw new Error("Fast smoke download did not complete");
}
const filesPresent = run([
  "exec",
  container,
  "sh",
  "-ec",
  'test -d "$1" && find "$1" -type f -size +0c | head -n 1',
  "_",
  slot.storage,
]).trim();
if (!filesPresent) throw new Error("Fast smoke completed download has no physical media file");

// 3b. Packaged ffmpeg/ffprobe lossless MKV dual-audio + subtitle + metadata verification inside runner
const mkvCheckRaw = run([
  "exec",
  container,
  "sh",
  "-ec",
  [
    "set -e",
    "printf '1\\n00:00:00,100 --> 00:00:00,500\\nSmoke Subtitle\\n' > /tmp/smoke-sub.srt",
    'ffmpeg -y -v error -i /app/public/pingufunk-media-qa/valid.mp4 -i /app/public/pingufunk-media-qa/valid.mp4 -i /tmp/smoke-sub.srt -map 0:v:0 -map 0:a:0 -map 1:a:0 -map 2:0 -c:v copy -c:a copy -c:s srt -metadata:s:a:0 language=deu -metadata:s:a:0 title=Deutsch -disposition:a:0 default -metadata:s:a:1 language=fra -disposition:a:1 0 -metadata:s:s:0 language=deu -metadata "title=Smoke MKV" -metadata date=2026-01-01 -metadata "comment=Sender: ARD" /tmp/smoke-dual.mkv',
    "ffprobe -v error -show_format -show_streams -print_format json /tmp/smoke-dual.mkv",
    "rm -f /tmp/smoke-sub.srt /tmp/smoke-dual.mkv",
  ].join("; "),
]);
const mkvCheck = JSON.parse(mkvCheckRaw);
const mkvAudio = (mkvCheck.streams ?? []).filter((s) => s.codec_type === "audio");
const mkvSub = (mkvCheck.streams ?? []).find((s) => s.codec_type === "subtitle");
const mkvTags = Object.fromEntries(
  Object.entries(mkvCheck.format?.tags ?? {}).map(([k, v]) => [k.toLowerCase(), v])
);
if (
  mkvAudio.length !== 2 ||
  mkvAudio[0]?.tags?.language !== "deu" ||
  mkvAudio[1]?.tags?.language !== "fra" ||
  mkvSub?.codec_name !== "subrip" ||
  mkvTags.title !== "Smoke MKV" ||
  mkvTags.comment !== "Sender: ARD"
) {
  throw new Error("Fast smoke packaged ffmpeg/ffprobe MKV dual-audio/subtitle/metadata check failed");
}

// 4. Restart persistence (also verifies idempotent PINGUFUNK_AUTO_MIGRATE second boot)
run(["restart", container]);
await waitReady();
const persisted = JSON.parse(curl("http://localhost:6767/api/download?mode=history&limit=10")).history.slots.find(
  (entry) => entry.nzo_id === id
);
if (!persisted || persisted.status !== "Completed" || persisted.storage !== slot.storage) {
  throw new Error("Fast smoke restart lost completed download history");
}

// 5. Controlled SIGTERM exit
run(["stop", "--time", "15", container]);
if (run(["inspect", "--format", "{{.State.ExitCode}}", container]).trim() !== "143") {
  throw new Error("Fast smoke did not exit cleanly with SIGTERM (143)");
}
console.log("Fast container boot (auto-migrate), Newznab/SAB download, restart persistence and SIGTERM gate passed");
NODE
