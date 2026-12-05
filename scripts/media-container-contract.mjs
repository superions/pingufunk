import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";

const container = process.argv[2];
const owner = process.env.PINGUFUNK_MEDIA_QA_OWNER;
function run(args, input) {
  const result = spawnSync("docker", args, {
    input,
    encoding: "utf8",
    timeout: args[0] === "stop" ? 20_000 : 10_000,
  });
  if (result.error || result.status !== 0) {
    const closedCode = result.stderr?.match(
      /Owned database read failed: ([A-Za-z0-9_.-]{1,40})\b/
    )?.[1];
    const notRunning = /is not running/i.test(result.stderr ?? "") ? "container-stopped" : null;
    const cause =
      result.error?.code === "ETIMEDOUT"
        ? "timeout"
        : closedCode || notRunning || `exit ${result.status}`;
    // Command arguments, URLs and raw database exceptions can contain secrets.
    throw new Error(`Disposable media command failed (${args[0]}: ${cause})`);
  }
  return args[0] === "logs" ? result.stdout + result.stderr : result.stdout;
}
if (
  !container ||
  !owner ||
  !/^pingufunk-media-app-\d+-\d+(?:-(?:sqlite|postgresql))?$/.test(container) ||
  run([
    "inspect",
    "--format",
    '{{index .Config.Labels "pingufunk.media-qa.owner"}}',
    container,
  ]).trim() !== owner
)
  throw new Error("Exact harness-owned media application required");
function request(endpoint, body, enqueueKey, expectedStatus) {
  const args = [
    "exec",
    ...(body === undefined ? [] : ["-i"]),
    container,
    "curl",
    expectedStatus === undefined ? "-fsS" : "-sS",
    "--max-time",
    "5",
  ];
  if (body !== undefined) args.push("-X", "POST", "--data-binary", "@-");
  if (enqueueKey !== undefined) args.push("-H", `X-Pingufunk-Enqueue-Key: ${enqueueKey}`);
  if (expectedStatus !== undefined) args.push("-w", "\n%{http_code}");
  const result = run([...args, `http://localhost:6767/${endpoint}`], body);
  if (expectedStatus === undefined) return JSON.parse(result);
  const split = result.lastIndexOf("\n");
  if (Number(result.slice(split + 1)) !== expectedStatus)
    throw new Error("Owned media response status mismatch");
  return JSON.parse(result.slice(0, split));
}
function rawRequest(url) {
  return run(["exec", container, "curl", "-fsS", "--max-time", "5", url]);
}
async function parseXml(xml) {
  // Parse the actual producer with the same locked XML library used by this product;
  // prefer local node_modules when present, otherwise use the tested migrator image
  // so CI container jobs do not need a duplicate host yarn install.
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
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    const migratorImage = process.env.PINGUFUNK_SMOKE_MIGRATOR_IMAGE;
    if (!migratorImage) throw error;
    const code =
      'let s="";process.stdin.setEncoding("utf8");process.stdin.on("data",(c)=>{s+=c;});process.stdin.on("end",async()=>{const {XMLParser}=await import("fast-xml-parser");const p=new XMLParser({ignoreAttributes:false,attributeNamePrefix:"@_",textNodeName:"#text",parseTagValue:false,parseAttributeValue:false,isArray:(_,j)=>["rss.channel.item","rss.channel.item.newznab:attr","caps.categories.category","caps.categories.category.subcat"].includes(j)});console.log(JSON.stringify(p.parse(s)));});';
    return JSON.parse(
      run(
        [
          "run",
          "--rm",
          "-i",
          "--network",
          "none",
          "--entrypoint",
          "node",
          migratorImage,
          "--input-type=module",
          "-e",
          code,
        ],
        xml
      )
    );
  }
}
function nzb(filename, duration, resolution = null) {
  const expected =
    duration === undefined
      ? null
      : {
          schema: "job_spec_v1",
          transport: filename.endsWith(".m3u8") ? "hls" : "mp4",
          audioLanguage: null,
        };
  void resolution;
  return expectedNzb(filename, expected);
}
function expectedNzb(filename, expected, sourceUrl) {
  const title = `Synthetic.${filename.replaceAll(".", "-")}`;
  const url = sourceUrl ?? `http://127.0.0.1:6767/pingufunk-media-qa/${filename}`;
  return {
    expected,
    body: `<?xml version="1.0"?><nzb><!-- ${Buffer.from(title).toString("base64")} --><!-- ${Buffer.from(url).toString("base64")} --><head>${expected === null ? "" : `<meta type="pingufunk-media-expectations">${Buffer.from(JSON.stringify(expected)).toString("base64")}</meta>`}</head></nzb>`,
  };
}
function readJob(id) {
  // Inspect persisted facts inside this owned image; never emit a URL or raw diagnostics.
  const code = `const { createDatabaseClient } = await import('./scripts/create-prisma-client.mjs'); const { client: db } = createDatabaseClient(); try { const row = await db.download.findUniqueOrThrow({ where: { id: process.argv[1] } }); console.log(JSON.stringify({ status: row.status, expectations: row.mediaExpectations, validation: row.mediaValidation, category: row.category, filePath: row.filePath })); } catch (error) { const code = /^P\\d{4}$/.test(error?.code ?? '') ? error.code : (error?.name || 'UnknownError').replace(/[^A-Za-z0-9_.-]/g, ''); console.error('Owned database read failed: ' + code); process.exitCode = 1; } finally { await db.$disconnect(); }`;
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return JSON.parse(run(["exec", container, "node", "--input-type=module", "-e", code, id]));
    } catch (error) {
      lastError = error;
      if (attempt < 4 && !/container-stopped|P2025/.test(String(error?.message))) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}
function readJobs(ids) {
  const code = `const { createDatabaseClient } = await import('./scripts/create-prisma-client.mjs'); const { client: db } = createDatabaseClient(); try { const ids = JSON.parse(process.argv[1]); const rows = await db.download.findMany({ where: { id: { in: ids } } }); const out = Object.fromEntries(rows.map((row) => [row.id, { status: row.status, expectations: row.mediaExpectations, validation: row.mediaValidation, category: row.category, filePath: row.filePath }])); console.log(JSON.stringify(out)); } catch (error) { const code = /^P\\d{4}$/.test(error?.code ?? '') ? error.code : (error?.name || 'UnknownError').replace(/[^A-Za-z0-9_.-]/g, ''); console.error('Owned database read failed: ' + code); process.exitCode = 1; } finally { await db.$disconnect(); }`;
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return JSON.parse(
        run(["exec", container, "node", "--input-type=module", "-e", code, JSON.stringify(ids)])
      );
    } catch (error) {
      lastError = error;
      if (attempt < 4 && !/container-stopped|P2025/.test(String(error?.message))) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}
async function waitForReady(timeoutMs = 30_000, endpoint = "api/download?mode=version") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      request(endpoint);
      return true;
    } catch {
      await delay(150);
    }
  }
  return false;
}
async function waitForTerminal(id, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const slots = request("api?mode=history&limit=100").history.slots;
    if (slots.some((slot) => slot.nzo_id === id)) break;
    await delay(100);
  }
  return readJob(id);
}
function muxReady() {
  return (
    run([
      "exec",
      container,
      "sh",
      "-c",
      "test -f /tmp/media-mux-ready && echo true || echo false",
    ]).trim() === "true"
  );
}
const terminalSnapshots = new Map();
function assertCompletedDiagnosis(id, job) {
  const diagnosis = request(`api/downloads/${id}/diagnostics`);
  if (
    diagnosis.job !== "completed" ||
    diagnosis.file !== "present" ||
    diagnosis.import.state !== "unknown" ||
    diagnosis.import.reason !== "integration_disabled" ||
    JSON.stringify(diagnosis).includes(job.filePath)
  )
    throw new Error("Closed job diagnosis reported wrong file or Arr import state");
}
request(
  "api/settings",
  JSON.stringify({
    "matching.minDuration": "0",
    "download.quality": "all",
    "download.convertToMkv": "false",
    // Fault injection below requires a waiting successor, not parallel transfers.
    "download.parallel.mp4": "1",
  })
);
let previousGuid;
let keyedReceipt;
for (const endpoint of ["api/newznab", "api/newznab/api"]) {
  const rss = rawRequest(`http://localhost:6767/${endpoint}?t=search&q=Synthetic&limit=1`);
  const parsed = await parseXml(rss);
  const channel = parsed.rss.channel;
  if (channel.item?.length !== 1 || channel["newznab:response"]?.["@_total"] !== "1")
    throw new Error("Source RSS count mismatch");
  const item = channel.item[0];
  const guid = item.guid?.["#text"] ?? item.guid;
  if (previousGuid !== undefined && guid !== previousGuid)
    throw new Error("Newznab aliases changed source GUID");
  previousGuid = guid;
  const nzbUrl = new URL(item.enclosure["@_url"]);
  const isStatelessGet =
    nzbUrl.pathname === "/api/newznab" &&
    nzbUrl.searchParams.get("t") === "get" &&
    Boolean(nzbUrl.searchParams.get("id"));
  if (
    !["localhost", "127.0.0.1"].includes(nzbUrl.hostname) ||
    nzbUrl.port !== "6767" ||
    !isStatelessGet
  )
    throw new Error("Unexpected source enclosure");
  const body = rawRequest(nzbUrl.href);
  const key = endpoint === "api/newznab" ? `${randomUUID()}:${Date.now()}` : undefined;
  const added = request("api/download?mode=addfile&cat=sonarr", body, key);
  if (added.status !== true || added.nzo_ids.length !== 1)
    throw new Error("RSS NZB enqueue failed");
  const id = added.nzo_ids[0];
  if (key) {
    keyedReceipt = { key, body, id };
    if (request("api?mode=addfile&cat=sonarr", body, key).nzo_ids[0] !== id)
      throw new Error("Lost-response acknowledgement created another transfer");
  }
  const row = await waitForTerminal(id, 30_000);
  const expected = JSON.parse(row.expectations ?? "null");
  const facts = JSON.parse(row.validation ?? "null");
  const history = request("api?mode=history").history.slots.find((slot) => slot.nzo_id === id);
  if (
    row.status !== "completed" ||
    expected?.schema !== "job_spec_v1" ||
    expected.transport !== "mp4" ||
    expected.audioLanguage !== null ||
    facts !== null ||
    history?.status !== "Completed" ||
    history.storage !== row.filePath.slice(0, row.filePath.lastIndexOf("/"))
  )
    throw new Error("RSS to downloaded-file consumer mismatch");
  terminalSnapshots.set(id, row);
}
console.log("Both actual Newznab paths to NZB, queue, downloaded file and SAB history passed");

// Prove the real worker corrects the label without changing either encoded stream.
const audioSource = "https://synthetic.example.invalid/pingufunk-media-qa/audio-label.mp4";
const audioId = Buffer.from("crid://synthetic/audio-label").toString("base64url");
const audioExpected = {
  version: 2,
  duration: null,
  audio: null,
  resolution: null,
  sourceAudio: {
    provider: "ard_media",
    videoId: audioId,
    mediaIdentity: createHash("sha256").update(audioSource).digest("hex"),
    language: "de",
  },
};
const labeledId = request(
  "api?mode=addfile&cat=sonarr",
  expectedNzb("audio-label.mp4", audioExpected, audioSource).body
).nzo_ids[0];
const labeled = await waitForTerminal(labeledId, 30_000);
if (labeled.status !== "completed" || labeled.validation !== null || !labeled.filePath)
  throw new Error("Audio label fixture did not complete");
const label = JSON.parse(
  run([
    "exec",
    container,
    "ffprobe",
    "-v",
    "error",
    "-select_streams",
    "a",
    "-show_entries",
    "stream_tags=language",
    "-of",
    "json",
    labeled.filePath,
  ])
);
if (label.streams?.length !== 1 || !["de", "deu", "ger"].includes(label.streams[0].tags?.language))
  throw new Error("German source audio label was not corrected");
for (const stream of ["0:v:0", "0:a:0"]) {
  const hash = (file) =>
    run([
      "exec",
      container,
      "ffmpeg",
      "-v",
      "error",
      "-i",
      file,
      "-map",
      stream,
      "-c",
      "copy",
      "-f",
      "hash",
      "-hash",
      "sha256",
      "-",
    ]).trim();
  if (hash(labeled.filePath) !== hash("/app/public/pingufunk-media-qa/audio-label.mp4"))
    throw new Error("Audio label correction changed an encoded stream");
}
terminalSnapshots.set(labeledId, labeled);
console.log("German audio label corrected without re-encoding audio or video");

// Verify flat job_spec_v1 and historical v3 compatibility across MP4 and HLS without post-download validation.
for (const [label, expected, filename, expectedTransport] of [
  [
    "job_spec_v1 mp4",
    { schema: "job_spec_v1", transport: "mp4", audioLanguage: null },
    "valid.mp4",
    "mp4",
  ],
  [
    "job_spec_v1 hls",
    { schema: "job_spec_v1", transport: "hls", audioLanguage: null },
    "stream.m3u8",
    "hls",
  ],
  [
    "legacy v3 mp4",
    {
      version: 3,
      mediaKind: "series",
      durations: {
        source: { seconds: 2, provenance: "source_catalogue", tolerancePercent: 10 },
        metadata: null,
      },
      audio: null,
      sourceAudio: null,
      resolution: null,
    },
    "valid.mp4",
    "mp4",
  ],
]) {
  const added = request("api?mode=addfile&cat=sonarr", expectedNzb(filename, expected).body);
  if (added.status !== true || added.nzo_ids.length !== 1)
    throw new Error(`Fixture enqueue failed (${label})`);
  const id = added.nzo_ids[0];
  const job = await waitForTerminal(id, 60_000);
  const stored = JSON.parse(job.expectations ?? "null");
  if (
    job.status !== "completed" ||
    stored?.schema !== "job_spec_v1" ||
    stored.transport !== expectedTransport
  )
    throw new Error(
      `Flat JobSpec contract mismatch (${label}: status=${job.status}, stored=${job.expectations})`
    );
  const facts = JSON.parse(job.validation ?? "null");
  assertCompletedDiagnosis(id, job);
  if (facts !== null) throw new Error("Completed file unexpectedly acquired media facts");
  const physical = run([
    "exec",
    container,
    "node",
    "-e",
    'const fs=require("node:fs");const s=fs.lstatSync(process.argv[1]);console.log(s.isFile()&&!s.isSymbolicLink()&&s.size>0)',
    job.filePath,
  ]).trim();
  if (physical !== "true") throw new Error("Completed job has no physical file");
  terminalSnapshots.set(id, job);
}
console.log("Flat job_spec_v1, legacy v3 read compatibility and HLS completions passed");

for (const [filename, duration, status, convert, resolution] of [
  ["valid.mp4", undefined, "completed", false],
  ["valid.mp4", null, "completed", false],
  ["valid.mp4", 2, "completed", false],
  ["valid.mp4", 120, "completed", false],
  ["no-audio.mp4", null, "completed", false],
  ["invalid.mp4", null, "completed", false],
  ["truncated.mp4", null, "completed", false],
  ["missing.mp4", null, "failed", false],
  ["stream.m3u8", 2, "completed", false],
  ["stream.m3u8", 2, "completed", true],
  ["valid.mp4", 2, "completed", true],
  ["720p.mp4", 2, "completed", false, { width: 1280, height: 720 }],
  ["720p.mp4", 2, "completed", false, { width: 1920, height: 1080 }],
  ["720p.mp4", 2, "completed", false, { width: 1920, height: 720 }],
]) {
  request("api/settings", JSON.stringify({ key: "download.convertToMkv", value: String(convert) }));
  const fixture = nzb(filename, duration, resolution);
  const added = request("api?mode=addfile&cat=sonarr", fixture.body);
  if (added.status !== true || added.nzo_ids.length !== 1)
    throw new Error("Synthetic enqueue failed");
  const id = added.nzo_ids[0];
  const job = await waitForTerminal(id, 60_000);
  if (
    job.status !== status ||
    job.expectations !== (fixture.expected === null ? null : JSON.stringify(fixture.expected)) ||
    job.category !== "sonarr"
  )
    throw new Error("Synthetic media status/persistence mismatch");
  const history = request("api?mode=history").history.slots.find((slot) => slot.nzo_id === id);
  const aliasHistory = request("api/download?mode=history").history.slots.find(
    (slot) => slot.nzo_id === id
  );
  if (JSON.stringify(aliasHistory) !== JSON.stringify(history))
    throw new Error("SAB aliases disagree on persisted history");
  if (!history || history.status !== (status === "completed" ? "Completed" : "Failed"))
    throw new Error("SAB consumer status mismatch");
  if (status === "completed") {
    assertCompletedDiagnosis(id, job);
    if (
      job.validation !== null ||
      !job.filePath ||
      history.storage !== job.filePath.slice(0, job.filePath.lastIndexOf("/"))
    )
      throw new Error("Synthetic completed file/import path mismatch");
  } else if (
    job.validation !== null ||
    history.fail_message === "" ||
    (resolution && job.filePath !== null)
  ) {
    throw new Error("Failed media exposed validation success");
  }
  terminalSnapshots.set(id, job);
}
run(["restart", container]);
if (!(await waitForReady(30_000, "api/download?mode=version")))
  throw new Error("Disposable media runtime failed to restart");
const afterRestart = readJobs([...terminalSnapshots.keys()]);
for (const [id, before] of terminalSnapshots) {
  if (JSON.stringify(afterRestart[id]) !== JSON.stringify(before))
    throw new Error("Restart changed persisted terminal media facts");
}
if (!keyedReceipt) throw new Error("Keyed enqueue fixture missing");
const totalJobs = () =>
  request("api?mode=history").history.noofslots_total +
  request("api?mode=queue").queue.noofslots_total;
const beforeRepeat = totalJobs();
for (const endpoint of ["api", "api/download"]) {
  if (
    request(`${endpoint}?mode=addfile&cat=sonarr`, keyedReceipt.body, keyedReceipt.key)
      .nzo_ids[0] !== keyedReceipt.id
  )
    throw new Error("Container restart lost durable enqueue receipt");
}
if (
  totalJobs() !== beforeRepeat ||
  JSON.stringify(readJob(keyedReceipt.id)) !==
    JSON.stringify(terminalSnapshots.get(keyedReceipt.id))
)
  throw new Error("Acknowledgement changed completed job/history");
console.log(
  "Durable keyed acknowledgement survived real container restart without another transfer"
);
console.log(
  "Real progressive/mux/HLS transfers, HTTP failure, queue continuation and SAB history passed"
);

// Real consumer mutations use only this harness's rows and private job files.
const completedIds = [...terminalSnapshots]
  .filter(([, row]) => row.status === "completed")
  .map(([id]) => id);
function fileExists(file) {
  return (
    run([
      "exec",
      container,
      "sh",
      "-c",
      'test -e "$1" && echo true || echo false',
      "_",
      file,
    ]).trim() === "true"
  );
}
const neighborPath = terminalSnapshots.get(completedIds[2]).filePath;
for (const [index, endpoint] of ["api", "api/download"].entries()) {
  const id = completedIds[index];
  const ownPath = terminalSnapshots.get(id).filePath;
  if (!fileExists(ownPath) || !fileExists(neighborPath))
    throw new Error("Missing owned completion fixture");
  const removed = request(`${endpoint}?mode=history&name=delete&value=${id}&del_files=1`);
  if (
    removed.status !== true ||
    fileExists(ownPath) ||
    !fileExists(neighborPath) ||
    request(`${endpoint}?mode=history`).history.slots.some((row) => row.nzo_id === id)
  )
    throw new Error("History removal failed to isolate its completed file");
}
const failedEntry = [...terminalSnapshots].find(([, row]) => row.status === "failed");
const retried = request(`api/download?mode=history&name=retry&value=${failedEntry[0]}`);
if (retried.status !== true || !retried.nzo_id || retried.nzo_id === failedEntry[0])
  throw new Error("Retry failed to create an independent job");
const retryRow = await waitForTerminal(retried.nzo_id, 30_000);
if (
  retryRow.status !== "failed" ||
  retryRow.validation !== null ||
  retryRow.expectations !== failedEntry[1].expectations ||
  request("api?mode=history").history.slots.some((row) => row.nzo_id === failedEntry[0])
)
  throw new Error("Retry lost expectations or bypassed the failed-transfer gate");
console.log("Both SAB aliases, real isolated completed-file removal and transfer retry passed");

// Stop the actual writing Next process during an actual FFmpeg stream-copy mux,
// not merely a mocked kill call. The fixture wrapper slows only this next mux.
request("api/settings", JSON.stringify({ "download.convertToMkv": "true" }));
run([
  "exec",
  container,
  "node",
  "-e",
  'const fs=require("node:fs");fs.writeFileSync("/tmp/slow-next-mux","synthetic",{flag:"wx"});fs.chownSync("/tmp/slow-next-mux",Number(process.env.PUID),Number(process.env.PGID));',
]);
const shutdownId = request("api?mode=addfile&cat=sonarr", nzb("slow-mux.mp4", 5).body).nzo_ids[0];
const muxDeadline = Date.now() + 30_000;
let actualMux = false;
while (!actualMux && Date.now() < muxDeadline) {
  if (!muxReady()) {
    await delay(100);
    continue;
  }
  actualMux =
    run([
      "exec",
      container,
      "node",
      "-e",
      // Cross-architecture Docker exposes the actual interpreter before the
      // executable twice; still require its exact FFmpeg path and owned flag.
      'const fs=require("node:fs");console.log(fs.existsSync("/tmp/media-mux-ready")&&fs.readdirSync("/proc").filter(x=>/^\\d+$/.test(x)).some(pid=>{try{const a=fs.readFileSync("/proc/"+pid+"/cmdline","utf8").split("\\0");const executable=a[0]==="/usr/bin/ffmpeg"||(/^\\/usr\\/bin\\/qemu-(x86_64|aarch64)$/.test(a[0])&&a[1]==="/usr/bin/ffmpeg"&&a[2]==="/usr/bin/ffmpeg");return executable&&a.includes("-re");}catch{return false}}));',
    ]).trim() === "true";
  if (!actualMux) await delay(100);
}
if (!actualMux || readJob(shutdownId).status !== "converting")
  throw new Error("Actual owned mux was not running before shutdown");
const neighborBefore = run([
  "exec",
  container,
  "node",
  "-e",
  'console.log(require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync(process.argv[1])).digest("hex"))',
  neighborPath,
]);
request("api/settings", JSON.stringify({ "download.convertToMkv": "false" }));
const followingId = request("api?mode=addfile&cat=sonarr", nzb("valid.mp4", 2).body).nzo_ids[0];
if (readJob(followingId).status !== "queued")
  throw new Error("Mux shutdown fixture did not retain its waiting successor");
run(["stop", "--time", "15", container]);
if (run(["inspect", "--format", "{{.State.ExitCode}}", container]).trim() !== "143")
  throw new Error("Writer did not drain through its controlled SIGTERM handler");
run(["start", container]);
const afterStopDeadline = Date.now() + 30_000;
if (!(await waitForReady(30_000, "api?mode=version")))
  throw new Error("Writer did not restart after mux shutdown");
const shutRow = readJob(shutdownId);
if (shutRow.status !== "failed" || shutRow.validation !== null)
  throw new Error(
    `Mux shutdown left status=${shutRow.status}; validation=${shutRow.validation === null ? "absent" : "present"}`
  );
const followingRow = await waitForTerminal(
  followingId,
  Math.max(1_000, afterStopDeadline - Date.now())
);
if (followingRow.status !== "completed" || !fileExists(followingRow.filePath))
  throw new Error("Following queue job lost progress after mux shutdown");
if (
  run([
    "exec",
    container,
    "node",
    "-e",
    'console.log(require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync(process.argv[1])).digest("hex"))',
    neighborPath,
  ]) !== neighborBefore
)
  throw new Error("Mux shutdown changed a neighboring file");
console.log("Actual mux SIGTERM drain, failed persistence and following queue progress passed");

const pgContainer = process.env.PINGUFUNK_MEDIA_QA_PG_CONTAINER;
if (pgContainer) {
  if (
    !/^pingufunk-media-pg-\d+-\d+$/.test(pgContainer) ||
    run([
      "inspect",
      "--format",
      '{{index .Config.Labels "pingufunk.media-qa.owner"}}',
      pgContainer,
    ]).trim() !== owner
  )
    throw new Error("Exact harness-owned PostgreSQL required");
  request("api/settings", JSON.stringify({ "download.convertToMkv": "true" }));
  run([
    "exec",
    container,
    "node",
    "-e",
    'const fs=require("node:fs");fs.rmSync("/tmp/media-mux-ready",{force:true});fs.writeFileSync("/tmp/slow-next-mux","synthetic",{flag:"wx"});fs.chownSync("/tmp/slow-next-mux",Number(process.env.PUID),Number(process.env.PGID));',
  ]);
  const interruptedFixture = nzb("slow-mux.mp4", 5);
  const fixture = nzb("valid.mp4", 2);
  const interruptedId = request("api?mode=addfile&cat=sonarr", interruptedFixture.body).nzo_ids[0];
  const muxDeadline = Date.now() + 30_000;
  let ready = false;
  do {
    ready = muxReady();
    if (!ready) await delay(100);
  } while (!ready && Date.now() < muxDeadline);
  if (!ready) throw new Error("Owned mux synchronization failed");
  run(["pause", pgContainer]);
  try {
    if (run(["inspect", "--format", "{{.State.Paused}}", pgContainer]).trim() !== "true")
      throw new Error("Owned database pause was not confirmed");
    // Observe the closed runtime contract after the confirmed fault, not a logging catch path.
    const failureDeadline = Date.now() + 30_000;
    let pausedFailure = false;
    do {
      const worker = request("api/health?mode=ready", undefined, undefined, 503).worker;
      pausedFailure = worker.state === "paused" && worker.drainRequested === false;
      if (!pausedFailure) await delay(200);
    } while (!pausedFailure && Date.now() < failureDeadline);
    if (!pausedFailure) throw new Error("Worker did not pause at its failed DB write");
    const unavailable = run([
      "exec",
      container,
      "curl",
      "-sS",
      "--max-time",
      "5",
      "-o",
      "/dev/null",
      "-w",
      "%{http_code}",
      "http://localhost:6767/api/download?mode=queue",
    ]).trim();
    if (unavailable !== "500") throw new Error("DB outage still reported healthy queue API");
  } finally {
    run(["unpause", pgContainer]);
  }
  request("api/settings", JSON.stringify({ "download.convertToMkv": "false" }));
  const interrupted = readJob(interruptedId);
  if (
    !["downloading", "converting", "failed"].includes(interrupted.status) ||
    interrupted.validation !== null
  )
    throw new Error(
      `DB outage left unexpected ${interrupted.status} with validation=${interrupted.validation !== null}`
    );
  const reconnectReceipt = request("api?mode=addfile&cat=sonarr", fixture.body);
  if (
    reconnectReceipt.status !== true ||
    reconnectReceipt.nzo_ids?.length !== 1 ||
    !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(reconnectReceipt.nzo_ids[0])
  )
    throw new Error("Owned reconnect enqueue did not acknowledge one UUID job");
  const nextId = reconnectReceipt.nzo_ids[0];
  if (nextId === interruptedId)
    throw new Error("Owned unkeyed reconnect enqueue reused the interrupted job");
  if (terminalSnapshots.has(nextId))
    throw new Error("Owned reconnect enqueue returned a historical terminal receipt");
  // Independent SQL read distinguishes an acknowledged-but-missing row from
  // client/query failures after the intentional outage. The UUID is validated.
  const acknowledgedRows = run([
    "exec",
    pgContainer,
    "psql",
    "-At",
    "-U",
    "postgres",
    "-d",
    "pingufunk_media_qa",
    "-c",
    `SELECT count(*) FROM "Download" WHERE id='${nextId}'`,
  ]).trim();
  if (acknowledgedRows !== "1") {
    if (process.env.PINGUFUNK_MEDIA_QA_TRACE === "1") {
      // Never emit statements/parameters: even QA logs may contain URL values.
      // Correlate only this owned server's Download insert and UUID parameter.
      const inserts = [];
      const pending = new Set();
      for (const line of run(["logs", pgContainer]).split("\n")) {
        const pid = line.match(/\[(\d+)\]/)?.[1];
        if (pid && /INSERT INTO "public"\."Download"/.test(line)) pending.add(pid);
        const id = line.match(/DETAIL:\s+parameters:\s+\$1 = '([a-f0-9-]{36})'/i)?.[1];
        if (pid && id && pending.delete(pid)) inserts.push(id);
      }
      console.log(
        JSON.stringify({
          ownedSqlTrace: true,
          downloadInserts: inserts.length,
          acknowledgementInsertObserved: inserts.includes(nextId),
        })
      );
    }
    const shape = run([
      "exec",
      pgContainer,
      "psql",
      "-At",
      "-U",
      "postgres",
      "-d",
      "pingufunk_media_qa",
      "-c",
      "SELECT count(*), count(*) FILTER (WHERE status='queued'), count(*) FILTER (WHERE status='completed'), count(*) FILTER (WHERE status='failed') FROM \"Download\"",
    ]).trim();
    if (!/^\d+\|\d+\|\d+\|\d+$/.test(shape)) throw new Error("Owned SQL diagnostic shape invalid");
    throw new Error(
      `Owned reconnect acknowledged a job absent from PostgreSQL (total|queued|completed|failed=${shape})`
    );
  }
  console.log("Owned reconnect acknowledgement has one independently persisted PostgreSQL row");
  const nextRow = await waitForTerminal(nextId, 30_000);
  if (readJob(interruptedId).status !== "failed" || nextRow.status !== "completed")
    throw new Error("Worker reconnect did not reconcile and drain safely");
  console.log("Owned PostgreSQL worker outage, failed-write pause and next-wakeup recovery passed");
}

// A planned update must finish active media, retain later admissions and only
// restart after the common supervisor is idle. This is distinct from forced TERM.
request("api/settings", JSON.stringify({ "download.convertToMkv": "true" }));
run([
  "exec",
  container,
  "node",
  "-e",
  'const fs=require("node:fs");fs.rmSync("/tmp/media-mux-ready",{force:true});fs.writeFileSync("/tmp/slow-next-mux","synthetic",{flag:"wx"});fs.chownSync("/tmp/slow-next-mux",Number(process.env.PUID),Number(process.env.PGID));',
]);
const plannedId = request("api?mode=addfile&cat=sonarr", nzb("slow-mux.mp4", 5).body).nzo_ids[0];
const plannedDeadline = Date.now() + 40_000;
while (Date.now() < plannedDeadline && !muxReady()) await delay(100);
while (Date.now() < plannedDeadline && readJob(plannedId).status !== "converting") await delay(100);
if (readJob(plannedId).status !== "converting") throw new Error("Planned drain had no active mux");
run(["kill", "--signal", "USR2", container]);
request("api/settings", JSON.stringify({ "download.convertToMkv": "false" }));
const plannedNext = request("api?mode=addfile&cat=sonarr", nzb("valid.mp4", 2).body).nzo_ids[0];
const waitingBefore = readJob(plannedNext);
if (waitingBefore.status !== "queued") throw new Error("Planned drain started a later job");
const plannedFile = await waitForTerminal(plannedId, Math.max(1_000, plannedDeadline - Date.now()));
if (plannedFile.status !== "completed" || !fileExists(plannedFile.filePath))
  throw new Error("Planned drain lost its active media");
let idle = false;
while (Date.now() < plannedDeadline && !idle) {
  const worker = request("api/system").runtime.worker;
  idle =
    worker.drainRequested === true &&
    worker.state === "paused" &&
    worker.exclusiveOwnership === "idle";
  if (!idle) await delay(100);
}
if (!idle || JSON.stringify(readJob(plannedNext)) !== JSON.stringify(waitingBefore))
  throw new Error("Planned drain did not release ownership and preserve its queued job");
run(["stop", "--time", "15", container]);
if (run(["inspect", "--format", "{{.State.ExitCode}}", container]).trim() !== "143")
  throw new Error("Planned update did not stop its idle writer cleanly");
run(["start", container]);
const resumedDeadline = Date.now() + 40_000;
if (!(await waitForReady(40_000, "api?mode=version")))
  throw new Error("Planned update failed to restart");
const plannedNextRow = await waitForTerminal(
  plannedNext,
  Math.max(1_000, resumedDeadline - Date.now())
);
if (
  plannedNextRow.status !== "completed" ||
  !fileExists(plannedNextRow.filePath) ||
  !fileExists(plannedFile.filePath)
)
  throw new Error("Planned update lost completed media or its queued successor");
console.log(
  "Planned SIGUSR2 drain finished active mux, retained admission and resumed after idle restart"
);
