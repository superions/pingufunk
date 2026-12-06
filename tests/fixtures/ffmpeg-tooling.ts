import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";

export interface ResolvedFfmpegTools {
  mode: "real" | "synthetic";
  ffmpegPath: string;
  ffprobePath: string;
}

function findRealExecutable(envKey: string, binaryName: string): string | null {
  const configured = process.env[envKey]?.trim();
  if (configured && path.isAbsolute(configured)) {
    const check = spawnSync(configured, ["-version"], { encoding: "utf8", timeout: 5000 });
    if (check.status === 0) return configured;
  }
  const which = spawnSync("which", [binaryName], { encoding: "utf8", timeout: 5000 });
  if (which.status === 0) {
    const resolved = which.stdout.trim().split(/\r?\n/)[0]?.trim();
    if (resolved && path.isAbsolute(resolved)) {
      const check = spawnSync(resolved, ["-version"], { encoding: "utf8", timeout: 5000 });
      if (check.status === 0) return resolved;
    }
  }
  return null;
}

const SYNTHETIC_FFMPEG_BODY = `
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
if (args.includes("-version")) {
  process.stdout.write("ffmpeg version synthetic-7.1\\n");
  process.exit(0);
}

const outputPath = args.at(-1);
if (!outputPath || outputPath.startsWith("-")) process.exit(2);
if (args.includes("-n") && fs.existsSync(outputPath)) {
  process.stderr.write("Output file exists\\n");
  process.exit(1);
}

function loadInput(spec, inputFormat) {
  if (inputFormat === "lavfi") {
    const sizeMatch = /size=(\\d+)x(\\d+)/.exec(spec);
    if (spec.startsWith("color=") || spec.startsWith("testsrc")) {
      return {
        tags: {},
        streams: [{
          codec_type: "video",
          codec_name: "rawvideo",
          width: sizeMatch ? Number(sizeMatch[1]) : 160,
          height: sizeMatch ? Number(sizeMatch[2]) : 90,
          disposition: { default: 0 },
          tags: {},
        }],
      };
    }
    if (spec.startsWith("sine=")) {
      return {
        tags: {},
        streams: [{
          codec_type: "audio",
          codec_name: "pcm",
          disposition: { default: 0 },
          tags: {},
        }],
      };
    }
    throw new Error("Unsupported lavfi source: " + spec);
  }
  if (!fs.existsSync(spec)) {
    throw new Error("Missing input file: " + spec);
  }
  const raw = fs.readFileSync(spec, "utf8");
  if (/\\.srt$/i.test(spec)) {
    return {
      tags: {},
      streams: [{
        codec_type: "subtitle",
        codec_name: "subrip",
        disposition: { default: 0 },
        tags: {},
      }],
    };
  }
  const parsed = JSON.parse(raw);
  if (parsed?.syntheticMedia !== 1) throw new Error("Invalid synthetic container: " + spec);
  return {
    tags: { ...(parsed.format?.tags ?? {}) },
    streams: (parsed.streams ?? []).map((s) => ({
      ...s,
      disposition: { ...(s.disposition ?? { default: 0 }) },
      tags: { ...(s.tags ?? {}) },
    })),
  };
}

const inputs = [];
const maps = [];
const containerTags = {};
const streamMeta = [];
const streamDispositions = [];
let pendingFormat = null;
let mapMetadataIndex = null;
let disableAudio = false;
let disableVideo = false;
let vCodec = null;
let aCodec = null;
let sCodec = null;

for (let i = 0; i < args.length - 1; i++) {
  const tok = args[i];
  if (tok === "-f") { pendingFormat = args[++i]; continue; }
  if (tok === "-i") { inputs.push(loadInput(args[++i], pendingFormat)); pendingFormat = null; continue; }
  if (tok === "-map") { maps.push(args[++i]); continue; }
  if (tok === "-map_metadata") { mapMetadataIndex = Number(args[++i]); continue; }
  if (tok === "-an") { disableAudio = true; continue; }
  if (tok === "-vn") { disableVideo = true; continue; }
  if (tok === "-c:v") { vCodec = args[++i]; continue; }
  if (tok === "-c:a") { aCodec = args[++i]; continue; }
  if (tok === "-c:s") { sCodec = args[++i]; continue; }
  if (tok === "-metadata") {
    const kv = args[++i] || "";
    const eq = kv.indexOf("=");
    if (eq > 0) containerTags[kv.slice(0, eq)] = kv.slice(eq + 1);
    continue;
  }
  if (tok.startsWith("-metadata:s:")) {
    const spec = tok.slice("-metadata:s:".length);
    const [kind, idxStr] = spec.split(":");
    const kv = args[++i] || "";
    const eq = kv.indexOf("=");
    if (eq > 0) streamMeta.push({ kind, index: Number(idxStr), key: kv.slice(0, eq), value: kv.slice(eq + 1) });
    continue;
  }
  if (tok.startsWith("-disposition:")) {
    const spec = tok.slice("-disposition:".length);
    const [kind, idxStr] = spec.split(":");
    streamDispositions.push({ kind, index: Number(idxStr), value: args[++i] || "0" });
    continue;
  }
  // Skip flags that consume one value
  if (["-v", "-t", "-preset", "-b:v", "-strict", "-c", "-protocol_whitelist"].includes(tok)) {
    i++;
    continue;
  }
}

if (inputs.length === 0) process.exit(1);

const outStreams = [];
function cloneStream(s) {
  return { ...s, disposition: { ...(s.disposition ?? { default: 0 }) }, tags: { ...(s.tags ?? {}) } };
}
function mapType(kindChar) {
  if (kindChar === "v") return "video";
  if (kindChar === "a") return "audio";
  if (kindChar === "s") return "subtitle";
  return null;
}

if (maps.length === 0) {
  for (const inp of inputs) {
    for (const s of inp.streams) {
      if (disableAudio && s.codec_type === "audio") continue;
      if (disableVideo && s.codec_type === "video") continue;
      outStreams.push(cloneStream(s));
    }
  }
} else {
  for (const spec of maps) {
    const optional = spec.endsWith("?");
    const clean = optional ? spec.slice(0, -1) : spec;
    const parts = clean.split(":");
    const inp = inputs[Number(parts[0])];
    if (!inp) { if (optional) continue; process.exit(1); }
    if (parts.length === 1) {
      for (const s of inp.streams) outStreams.push(cloneStream(s));
    } else if (/^\\d+$/.test(parts[1])) {
      const s = inp.streams[Number(parts[1])];
      if (s) outStreams.push(cloneStream(s));
      else if (!optional) process.exit(1);
    } else {
      const wanted = mapType(parts[1]);
      const matching = inp.streams.filter((s) => s.codec_type === wanted);
      if (parts.length === 2) {
        if (matching.length === 0 && !optional) process.exit(1);
        for (const s of matching) outStreams.push(cloneStream(s));
      } else {
        const s = matching[Number(parts[2])];
        if (s) outStreams.push(cloneStream(s));
        else if (!optional) process.exit(1);
      }
    }
  }
}

function normalizeCodec(name) {
  if (!name || name === "copy") return null;
  if (name === "libx264") return "h264";
  if (name === "libvpx-vp9") return "vp9";
  if (name === "srt") return "subrip";
  return name;
}

for (const s of outStreams) {
  if (s.codec_type === "video" && normalizeCodec(vCodec)) s.codec_name = normalizeCodec(vCodec);
  if (s.codec_type === "audio" && normalizeCodec(aCodec)) s.codec_name = normalizeCodec(aCodec);
  if (s.codec_type === "subtitle" && normalizeCodec(sCodec)) s.codec_name = normalizeCodec(sCodec);
}

for (const m of streamMeta) {
  const wanted = mapType(m.kind);
  const matching = outStreams.filter((s) => s.codec_type === wanted);
  if (matching[m.index]) matching[m.index].tags[m.key] = m.value;
}

for (const d of streamDispositions) {
  const wanted = mapType(d.kind);
  const matching = outStreams.filter((s) => s.codec_type === wanted);
  if (matching[d.index]) {
    const tokens = d.value.split("+");
    matching[d.index].disposition = {
      default: tokens.includes("default") ? 1 : 0,
      ...(tokens.includes("hearing_impaired") ? { hearing_impaired: 1 } : {}),
      ...(tokens.includes("forced") ? { forced: 1 } : {}),
    };
  }
}

// Reject non-conformant VP9/Opus stream copy into MP4 just like real FFmpeg.
if (/\\.mp4$/i.test(outputPath) && outStreams.some((s) => s.codec_name === "vp9" || s.codec_name === "opus")) {
  process.stderr.write("VP9/Opus not allowed in MP4\\n");
  process.exit(1);
}

const finalTags = {
  ...(mapMetadataIndex !== null && inputs[mapMetadataIndex] ? inputs[mapMetadataIndex].tags : {}),
  ...containerTags,
};
// Matroska uppercases custom tags like COMMENT when probed by ffprobe.
const normalizedTags = /\\.mkv$/i.test(outputPath)
  ? Object.fromEntries(
      Object.entries(finalTags).map(([k, v]) => [k === "comment" ? "COMMENT" : k, v])
    )
  : finalTags;

fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(
  outputPath,
  JSON.stringify({ syntheticMedia: 1, format: { tags: normalizedTags }, streams: outStreams })
);
`;

const SYNTHETIC_FFPROBE_BODY = `
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("-version")) {
  process.stdout.write("ffprobe version synthetic-7.1\\n");
  process.exit(0);
}
const target = args.at(-1);
if (!target || !fs.existsSync(target)) process.exit(1);
const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
if (parsed?.syntheticMedia !== 1) process.exit(1);
const selectIdx = args.indexOf("-select_streams");
const selectKind = selectIdx >= 0 ? args[selectIdx + 1] : null;
let streams = parsed.streams ?? [];
if (selectKind === "a") streams = streams.filter((s) => s.codec_type === "audio");
else if (selectKind === "v") streams = streams.filter((s) => s.codec_type === "video");
else if (selectKind === "s") streams = streams.filter((s) => s.codec_type === "subtitle");
process.stdout.write(JSON.stringify({ format: parsed.format ?? { tags: {} }, streams }));
`;

/**
 * Resolve real local `ffmpeg`/`ffprobe` binaries when installed on the host, or fall back to
 * strict executable Node shims on minimal CI hosts without host FFmpeg (never skipping tests).
 */
export async function resolveTestFfmpegTools(tempRoot: string): Promise<ResolvedFfmpegTools> {
  if (process.env.PINGUFUNK_FORCE_SYNTHETIC_FFMPEG !== "1") {
    const ffmpegPath = findRealExecutable("PINGUFUNK_FFMPEG_PATH", "ffmpeg");
    const ffprobePath = findRealExecutable("PINGUFUNK_FFPROBE_PATH", "ffprobe");
    if (ffmpegPath && ffprobePath) {
      return { mode: "real", ffmpegPath, ffprobePath };
    }
  }
  const ffmpegPath = path.join(tempRoot, "synthetic-ffmpeg");
  const ffprobePath = path.join(tempRoot, "synthetic-ffprobe");
  await writeFile(ffmpegPath, `#!${process.execPath}\n${SYNTHETIC_FFMPEG_BODY}`, { mode: 0o755 });
  await writeFile(ffprobePath, `#!${process.execPath}\n${SYNTHETIC_FFPROBE_BODY}`, { mode: 0o755 });
  return { mode: "synthetic", ffmpegPath, ffprobePath };
}
