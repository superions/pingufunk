#!/usr/bin/env bash
set -euo pipefail

# Fast (~15s) packaged container boot, Newznab XML/NZB, real MP4 download,
# restart persistence and controlled SIGTERM smoke for non-core CI changes.
RUNNER_IMAGE="${PINGUFUNK_SMOKE_RUNNER_IMAGE:-pingufunk-p09-runtime-qa}"
MIGRATOR_IMAGE="${PINGUFUNK_SMOKE_MIGRATOR_IMAGE:-pingufunk-p09-migrator-qa}"
MEDIA_QA_ID="${RANDOM}-${RANDOM}"
APP_CONTAINER="pingufunk-fast-smoke-${MEDIA_QA_ID}"
QA_PARENT="$(pwd)/downloads"
mkdir -p "$QA_PARENT"
QA_ROOT="$(mktemp -d "${QA_PARENT}/fast-smoke.XXXXXXXX")"
APP_STARTED=0

cleanup() {
  if [[ "$APP_STARTED" == 1 ]] || docker container inspect "$APP_CONTAINER" >/dev/null 2>&1; then
    docker stop --time 5 "$APP_CONTAINER" >/dev/null 2>&1 || true
    docker rm -f "$APP_CONTAINER" >/dev/null 2>&1 || true
  fi
  if [[ "$QA_ROOT" == "${QA_PARENT}/fast-smoke."* && -d "$QA_ROOT" ]]; then
    rm -rf -- "$QA_ROOT"
  fi
}
trap cleanup EXIT

DATABASE_URL="file:/qa/database.sqlite" docker run --rm --network none --user "$(id -u):$(id -g)" \
  -e DATABASE_URL -e DATABASE_PROVIDER=sqlite \
  --mount "type=bind,src=${QA_ROOT},dst=/qa" \
  --entrypoint node "$MIGRATOR_IMAGE" /app/scripts/database-migrate.mjs >/dev/null

DATABASE_URL="file:/qa/database.sqlite" docker run -d --name "$APP_CONTAINER" --network none \
  --label "pingufunk.media-qa.owner=$MEDIA_QA_ID" \
  -e DATABASE_URL -e DATABASE_PROVIDER=sqlite -e PINGUFUNK_WRITES_ENABLED=1 \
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

PINGUFUNK_SMOKE_MIGRATOR_IMAGE="$MIGRATOR_IMAGE" \
  PINGUFUNK_MEDIA_QA_OWNER="$MEDIA_QA_ID" \
  node --input-type=module - "$APP_CONTAINER" <<'NODE'
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const container = process.argv[2];
const migratorImage = process.env.PINGUFUNK_SMOKE_MIGRATOR_IMAGE;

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

async function parseXml(xml) {
  try {
    const { XMLParser } = await import("fast-xml-parser");
    return new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: "@_",
      textNodeName: "#text",
      parseTagValue: false,
      parseAttributeValue: false,
      isArray: (_tagName, jpath) =>
        jpath === "rss.channel.item" ||
        jpath === "rss.channel.item.newznab:attr" ||
        jpath === "caps.categories.category" ||
        jpath === "caps.categories.category.subcat",
    }).parse(xml);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND" || !migratorImage) throw error;
    const code =
      'let s="";process.stdin.setEncoding("utf8");process.stdin.on("data",(c)=>{s+=c;});process.stdin.on("end",async()=>{const {XMLParser}=await import("fast-xml-parser");const p=new XMLParser({ignoreAttributes:false,attributeNamePrefix:"@_",textNodeName:"#text",parseTagValue:false,parseAttributeValue:false,isArray:(_,j)=>["rss.channel.item","rss.channel.item.newznab:attr","caps.categories.category","caps.categories.category.subcat"].includes(j)});console.log(JSON.stringify(p.parse(s)));});';
    return JSON.parse(
      run(
        ["run", "--rm", "-i", "--network", "none", "--entrypoint", "node", migratorImage, "--input-type=module", "-e", code],
        xml
      )
    );
  }
}

await waitReady();

// 1. Health readiness
const health = JSON.parse(curl("http://localhost:6767/api/health?mode=ready"));
if (!health || health.liveness !== "alive" || health.schema?.ready !== true || health.writesEnabled !== true) throw new Error("Fast smoke readiness payload mismatch");

// 2. Newznab caps & search -> NZB
const caps = await parseXml(curl("http://localhost:6767/api/newznab?t=caps"));
const categoryIds = (caps.caps?.categories?.category ?? []).map((c) => c["@_id"]);
if (!categoryIds.includes("2000") || !categoryIds.includes("5000")) {
  throw new Error("Fast smoke Newznab caps missing 2000/5000");
}

curl(
  "http://localhost:6767/api/settings",
  JSON.stringify({ "matching.minDuration": "0", "download.quality": "all", "download.convertToMkv": "false" })
);
const rss = await parseXml(curl("http://localhost:6767/api/newznab?t=search&q=Synthetic&limit=1"));
const item = rss.rss?.channel?.item?.[0];
const nzbUrl = item?.enclosure?.["@_url"];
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

// 4. Restart persistence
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
console.log("Fast container boot, Newznab/SAB download, restart persistence and SIGTERM gate passed");
NODE
