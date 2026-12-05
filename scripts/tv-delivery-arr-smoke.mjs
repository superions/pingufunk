import {
  up,
  load,
  disposeOwned,
  disposeOnSignal,
  api,
  docker,
  bootstrap,
  seriesFixture,
  fixtureIndexersReady,
} from "./arr-test-instances.mjs";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const transport = process.argv[2];
const republished = process.argv[3] === "republished";
if (!["direct", "forwarded"].includes(transport))
  throw new Error("Owned direct/forwarded selection required");
if (process.argv[3] && !republished) throw new Error("Unknown TV delivery scenario");
const episodesPerSeason = Number(process.env.PINGUFUNK_ARR_QA_EPISODES_PER_SEASON ?? "5");
if (!Number.isInteger(episodesPerSeason) || episodesPerSeason < 1 || episodesPerSeason > 40)
  throw new Error("Owned TV delivery episodes-per-season out of range (1..40)");
const expected = episodesPerSeason * 2;
process.env.PINGUFUNK_ARR_QA_TV_DELIVERY = "1";
process.env.PINGUFUNK_ARR_QA_SKIP_RADARR = "1";
process.env.PINGUFUNK_ARR_QA_EPISODES_PER_SEASON = String(episodesPerSeason);
let root, manifest;
const removeSignalHandlers = disposeOnSignal(() => [root, manifest]);
const fail = (message) => {
  throw new Error(`Owned TV delivery: ${message}`);
};
async function command(body) {
  const created = await api(root, manifest, "sonarr", "/api/v3/command", body);
  // A bulk command also performs each real, freshly revalidated NZB grab;
  // its overall test deadline is not the indexer's 15-second request deadline.
  const deadline = Date.now() + 180_000;
  for (let attempt = 0; attempt < 360 && Date.now() < deadline; attempt++) {
    const result = await api(root, manifest, "sonarr", `/api/v3/command/${created.id}`);
    if (result.status === "completed") return;
    if (["failed", "aborted"].includes(result.status)) fail("native command failed (not retried)");
    await delay(500);
  }
  fail("native command deadline");
}
const histories = async () =>
  (await api(root, manifest, "sonarr", "/api/v3/history?page=1&pageSize=250")).records;
try {
  root = await up((allocated, current) => {
    root = allocated;
    manifest = current;
  });
  manifest = load(root);
  await bootstrap(root, manifest);
  await seriesFixture(root, manifest);
  const controller = manifest.apps.pingufunk.name;
  docker([
    "exec",
    controller,
    "ffmpeg",
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=black:s=1920x1080:r=1",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000",
    "-t",
    "60",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-c:a",
    "aac",
    "-metadata:s:a:0",
    "language=deu",
    "-movflags",
    "+faststart",
    "/qa/delivery.mp4",
  ]);
  const series = (await api(root, manifest, "sonarr", "/api/v3/series")).find(
    (row) => row.tvdbId === 2147483002
  );
  if (!series?.monitored) fail("verified monitored fixture missing");
  const definitions = await api(root, manifest, "sonarr", "/api/v3/qualitydefinition");
  await api(
    root,
    manifest,
    "sonarr",
    "/api/v3/qualitydefinition/update",
    // Only required because the synthetic 60s black-frame MP4 test fixture is ~400 KB (not for 0-byte HLS releases).
    definitions.map((row) => ({ ...row, minSize: 0 })),
    "PUT"
  );
  const indexers = await api(root, manifest, "sonarr", "/api/v3/indexer");
  const selected = indexers.find((row) => row.name === `Pingufunk isolated QA ${transport}`);
  if (!selected || indexers.length !== 2) fail("exact native fixture indexers required");
  for (const row of indexers)
    await api(
      root,
      manifest,
      "sonarr",
      `/api/v3/indexer/${row.id}?forceSave=true`,
      {
        ...row,
        enableRss: row.id === selected.id,
        enableAutomaticSearch: row.id === selected.id,
        enableInteractiveSearch: false,
      },
      "PUT"
    );
  await fixtureIndexersReady(
    root,
    manifest,
    "sonarr",
    indexers.map((row) => row.id)
  );
  const client = (await api(root, manifest, "sonarr", "/api/v3/downloadclient/schema")).find(
    (row) => row.implementation === "Sabnzbd"
  );
  if (!client) fail("native SAB schema missing");
  delete client.id;
  client.name = "Owned cold delivery SAB";
  client.enable = true;
  client.removeCompletedDownloads = false;
  const values = {
    host: "pingufunk",
    port: 6767,
    useSsl: false,
    urlBase: "",
    apiKey: "synthetic-qa-not-a-secret",
    tvCategory: "sonarr",
  };
  for (const field of client.fields) if (field.name in values) field.value = values[field.name];
  await api(root, manifest, "sonarr", "/api/v3/downloadclient", client);
  await api(root, manifest, "sonarr", "/api/v3/remotepathmapping", {
    host: "pingufunk",
    remotePath: "/downloads/",
    localPath: "/qa-downloads/",
  });
  mkdirSync(join(root, "sonarr", "synthetic-library", "Synthetic Series"), { recursive: true });
  // Bootstrap's connection probes must not discover the old fixture before
  // the test starts its deliberately cold search or RSS poll.
  await api(root, manifest, "pingufunk", "/api/settings", {
    "integration.sonarr.enabled": "true",
    "integration.sonarr.url": "http://sonarr:8989",
    "matching.minDuration": "0",
    "download.quality": "best",
    "download.convertToMkv": "false",
    "download.parallel.mp4": "8",
    "download.path": "/downloads",
  });
  docker(["restart", controller]); // Real cold process, not just a neutral RSS string assertion.
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      await api(root, manifest, "pingufunk", "/api/download?mode=queue");
      break;
    } catch {
      await delay(500);
    }
  }
  await command(
    republished ? { name: "RssSync" } : { name: "MissingEpisodeSearch", seriesId: series.id }
  );
  console.log(`Owned ${transport}: native RSS/search command completed; awaiting physical imports`);
  for (let attempt = 0; attempt < 240; attempt++) {
    const slots = (await api(root, manifest, "pingufunk", "/api/download?mode=history&limit=100"))
      .history.slots;
    if (slots.some((row) => row.status === "Failed")) fail("synthetic transfer failed");
    if (slots.length === expected && slots.every((row) => row.status === "Completed")) break;
    await delay(500);
  }
  await command({ name: "CheckForFinishedDownload" });
  let episodes;
  for (let attempt = 0; attempt < 180; attempt++) {
    episodes = await api(root, manifest, "sonarr", `/api/v3/episode?seriesId=${series.id}`);
    if (episodes.length === expected && episodes.filter((row) => row.hasFile).length === expected)
      break;
    await delay(500);
  }
  const importedCount = episodes?.filter((row) => row.hasFile).length ?? 0;
  if (episodes?.length !== expected || importedCount !== expected)
    fail(`native physical import incomplete (${importedCount}/${expected})`);
  const history = await histories();
  const grabs = history.filter((row) => row.eventType === "grabbed");
  if (grabs.length !== expected || new Set(grabs.map((row) => row.downloadId)).size !== expected)
    fail("duplicate/missing native grabs");
  // Batch episode-file lookup and physical stat verification (2 calls instead of 320 sequential docker execs).
  const episodeFiles = new Map(
    (await api(root, manifest, "sonarr", `/api/v3/episodefile?seriesId=${series.id}`)).map(
      (file) => [file.id, file]
    )
  );
  const pathsToVerify = [];
  for (const episode of episodes.filter((row) => row.hasFile)) {
    const file = episodeFiles.get(episode.episodeFileId);
    const grab = grabs.find((row) => row.episodeId === episode.id);
    if (
      !file ||
      file.seriesId !== series.id ||
      !file.path.startsWith("/config/synthetic-library/") ||
      !(file.size > 0) ||
      file.quality.quality.name !== "WEBDL-1080p" ||
      !history.some(
        (row) =>
          row.episodeId === episode.id &&
          row.eventType === "downloadFolderImported" &&
          row.downloadId === grab?.downloadId
      )
    )
      fail("native file/quality/history binding mismatch");
    pathsToVerify.push({ path: file.path, size: file.size });
  }
  const verifiedSizes = docker([
    "exec",
    manifest.apps.sonarr.name,
    "sh",
    "-ec",
    'for f in "$@"; do test -f "$f"; test ! -L "$f"; stat -c "%s" "$f"; done',
    "_",
    ...pathsToVerify.map((entry) => entry.path),
  ])
    .split(/\r?\n/)
    .filter(Boolean);
  if (verifiedSizes.length !== pathsToVerify.length) fail("physical verification count mismatch");
  for (let i = 0; i < pathsToVerify.length; i++) {
    if (Number(verifiedSizes[i]) !== pathsToVerify[i].size) fail("physical size mismatch");
  }
  await command({ name: "RssSync" });
  if ((await histories()).filter((row) => row.eventType === "grabbed").length !== expected)
    fail("repeat RSS caused a duplicate");
  const stats = JSON.parse(
    readFileSync(join(root, "pingufunk", "delivery-source-stats.json"), "utf8")
  );
  if (stats.transfers !== expected) fail("full-transfer cardinality mismatch");
  console.log(
    `Owned ${transport}: ${republished ? "republished RSS discovery" : "bulk search"} -> ${expected} real native imports; repeat RSS produced no duplicate`
  );
} catch (error) {
  console.error(
    error.message.startsWith("Owned")
      ? error.message
      : "Owned cold delivery gate failed; private diagnostics suppressed"
  );
  process.exitCode = 1;
} finally {
  removeSignalHandlers();
  if (manifest) {
    try {
      disposeOwned(root, manifest);
    } catch {
      console.error("Owned TV delivery cleanup incomplete; fixture retained for inspection");
      process.exitCode = 1;
    }
  }
}
