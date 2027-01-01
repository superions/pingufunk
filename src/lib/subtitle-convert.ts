import { XMLParser } from "fast-xml-parser";
import { decodeXmlEntities } from "./xml";

/** Hard upper bound for fetched subtitle payloads (10 MiB). */
export const MAX_SUBTITLE_BYTES = 10 * 1024 * 1024;
const TEN_HOURS_MS = 10 * 3600 * 1000;
const SIX_HOURS_MS = 6 * 3600 * 1000;

/** Matches only WebVTT cue markup tags (`<c.yellow>`, `<i>`, `<v Speaker>`, `<00:01:02.000>`), preserving literal `<`/`>` in dialogue. */
const WEBVTT_INLINE_TAG_PATTERN =
  /<\/?(?:c|i|b|u|ruby|rt|v|lang)(?:[.\s][^>]*)?>|<\d{2}:\d{2}(?::\d{2})?\.\d{3}>/gi;

interface SubtitleCue {
  startMs: number;
  endMs: number;
  text: string;
}

const ttmlParser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  processEntities: false,
  trimValues: false,
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
});

function formatSrtTimestamp(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1_000);
  const millis = clamped % 1_000;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")},${String(millis).padStart(3, "0")}`;
}

function parseClockOrOffsetMs(raw: string | undefined, frameRate = 25): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Offset time: e.g. `12.5s`, `1500ms`, `2m`, `1h`
  const offset = /^(\d+(?:\.\d+)?)(h|m|s|ms)$/i.exec(trimmed);
  if (offset) {
    const val = Number(offset[1]);
    if (!Number.isFinite(val)) return null;
    const unit = offset[2].toLowerCase();
    const mult = unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : unit === "s" ? 1_000 : 1;
    return Math.round(val * mult);
  }

  // Clock time: `HH:MM:SS.mmm`, `HH:MM:SS,mmm`, `MM:SS.mmm`, or `HH:MM:SS:ff`
  const clock = /^(?:(\d{1,2}):)?(\d{2}):(\d{2})(?:[.,](\d{1,3})|:(\d{2}))?$/.exec(trimmed);
  if (!clock) return null;
  const hours = Number(clock[1] ?? 0);
  const minutes = Number(clock[2]);
  const seconds = Number(clock[3]);
  if (minutes > 59 || seconds > 59) return null;

  let millis = 0;
  if (clock[4] !== undefined) {
    millis = Number(clock[4].padEnd(3, "0"));
  } else if (clock[5] !== undefined) {
    const frames = Number(clock[5]);
    millis = Math.round((frames / Math.max(1, frameRate)) * 1000);
  }
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis;
}

function normalizeCueText(raw: string): string {
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

function renderSrt(cues: SubtitleCue[]): string {
  const valid = cues
    .map((cue) => ({ ...cue, text: normalizeCueText(cue.text) }))
    .filter((cue) => cue.text.length > 0 && cue.endMs > cue.startMs);

  if (valid.length === 0) {
    throw new Error("No valid subtitle cues found");
  }

  // Normalize EBU-TT-D 10-hour broadcast timecode offset (`10:00:00.000`) back to 00:00:00,000.
  const minStart = Math.min(...valid.map((c) => c.startMs));
  const maxEnd = Math.max(...valid.map((c) => c.endMs));
  const shiftMs = minStart >= TEN_HOURS_MS && maxEnd - minStart < SIX_HOURS_MS ? TEN_HOURS_MS : 0;

  return (
    valid
      .map(
        (cue, idx) =>
          `${idx + 1}\n${formatSrtTimestamp(cue.startMs - shiftMs)} --> ${formatSrtTimestamp(cue.endMs - shiftMs)}\n${cue.text}`
      )
      .join("\n\n") + "\n"
  );
}

function parseWebVtt(text: string): SubtitleCue[] {
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const cues: SubtitleCue[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line || line.startsWith("WEBVTT")) {
      i++;
      continue;
    }
    // Skip WebVTT NOTE / STYLE / REGION metadata blocks until the next blank line.
    if (/^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(line)) {
      i++;
      while (i < lines.length && lines[i].trim() !== "") i++;
      continue;
    }

    let timingLine = line;
    if (!timingLine.includes("-->") && i + 1 < lines.length && lines[i + 1].includes("-->")) {
      i++;
      timingLine = lines[i].trim();
    }

    if (!timingLine.includes("-->")) {
      i++;
      continue;
    }

    const parts = timingLine.split("-->");
    const startMs = parseClockOrOffsetMs(parts[0]?.trim());
    // Strip trailing cue settings (`align:middle line:85%`).
    const endToken = parts[1]?.trim().split(/\s+/)[0];
    const endMs = parseClockOrOffsetMs(endToken);
    i++;

    const payloadLines: string[] = [];
    while (i < lines.length && lines[i].trim() !== "") {
      // Remove only real WebVTT inline cue tags (`<c.yellow>`, `<i>`, `<v Speaker>`, `<00:01:02.000>`).
      const cleaned = decodeXmlEntities(lines[i].replace(WEBVTT_INLINE_TAG_PATTERN, ""));
      payloadLines.push(cleaned);
      i++;
    }

    if (startMs !== null && endMs !== null && endMs > startMs) {
      cues.push({ startMs, endMs, text: payloadLines.join("\n") });
    }
  }
  return cues;
}

type OrderedXmlNode = Record<string, unknown>;

function collectInlineTtmlText(nodes: unknown): string {
  if (!Array.isArray(nodes)) return "";
  let out = "";
  for (const node of nodes as OrderedXmlNode[]) {
    if ("#text" in node && typeof node["#text"] === "string") {
      out += decodeXmlEntities(node["#text"]);
      continue;
    }
    if ("br" in node) {
      out += "\n";
      continue;
    }
    for (const [key, val] of Object.entries(node)) {
      if (key === ":@" || key.startsWith("@_")) continue;
      if (Array.isArray(val)) {
        out += collectInlineTtmlText(val);
      }
    }
  }
  return out;
}

function parseTtmlXml(text: string): SubtitleCue[] {
  // Defense-in-depth against XXE/Billion-Laughs alongside `processEntities: false`.
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(text)) {
    throw new Error("Unsafe XML DOCTYPE/ENTITY declaration rejected");
  }
  if (!/<(?:\w+:)?tt\b/i.test(text)) {
    throw new Error("Invalid TTML document: missing <tt> root element");
  }

  const parsed = ttmlParser.parse(text) as OrderedXmlNode[];
  const cues: SubtitleCue[] = [];
  let frameRate = 25;

  const visit = (nodes: unknown): void => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes as OrderedXmlNode[]) {
      const attrs = (node[":@"] ?? {}) as Record<string, string>;
      if ("tt" in node && attrs["@_frameRate"]) {
        const parsedRate = Number(attrs["@_frameRate"]);
        if (Number.isFinite(parsedRate) && parsedRate > 0 && parsedRate <= 120) {
          frameRate = parsedRate;
        }
      }
      if ("p" in node) {
        const startMs = parseClockOrOffsetMs(attrs["@_begin"], frameRate);
        let endMs = parseClockOrOffsetMs(attrs["@_end"], frameRate);
        if (endMs === null && startMs !== null && attrs["@_dur"]) {
          const durMs = parseClockOrOffsetMs(attrs["@_dur"], frameRate);
          if (durMs !== null && durMs > 0) endMs = startMs + durMs;
        }
        const cueText = collectInlineTtmlText(node.p);
        if (startMs !== null && endMs !== null && endMs > startMs && cueText.trim()) {
          cues.push({ startMs, endMs, text: cueText });
        }
        continue;
      }
      for (const [key, val] of Object.entries(node)) {
        if (key === ":@" || key === "#text") continue;
        if (Array.isArray(val)) visit(val);
      }
    }
  };

  visit(parsed);
  return cues;
}

/**
 * Convert TTML/EBU-TT-D XML, WebVTT, or SRT subtitle text into clean UTF-8 SRT.
 * Pure, side-effect-free, XXE-safe, and strictly capped at `MAX_SUBTITLE_BYTES` (10 MiB).
 */
export function convertSubtitleToSrt(
  raw: string | Buffer,
  formatHint?: "vtt" | "ttml" | "xml" | "srt"
): string {
  const byteLength = Buffer.isBuffer(raw) ? raw.byteLength : Buffer.byteLength(raw, "utf8");
  if (byteLength === 0) throw new Error("Empty subtitle payload");
  if (byteLength > MAX_SUBTITLE_BYTES) {
    throw new Error("Subtitle payload exceeds 10 MiB limit");
  }

  const decoded = (Buffer.isBuffer(raw) ? raw.toString("utf8") : raw).replace(/^\uFEFF/, "");
  const trimmed = decoded.trimStart();

  if (formatHint === "vtt" || trimmed.startsWith("WEBVTT")) {
    return renderSrt(parseWebVtt(decoded));
  }
  if (formatHint === "ttml" || formatHint === "xml" || trimmed.startsWith("<")) {
    return renderSrt(parseTtmlXml(decoded));
  }
  // Treat plain numbered cue blocks as SRT/VTT-compatible timing blocks.
  return renderSrt(parseWebVtt(decoded));
}

/**
 * Assemble multiple HLS WebVTT subtitle segments into a single monotonically ordered SRT file,
 * deduplicating cues repeated across segment boundaries.
 */
export function convertHlsWebVttSegmentsToSrt(segments: readonly (string | Uint8Array)[]): string {
  const allCues: SubtitleCue[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const segment of segments) {
    const byteLength =
      typeof segment === "string" ? Buffer.byteLength(segment, "utf8") : segment.byteLength;
    totalBytes += byteLength;
    if (totalBytes > MAX_SUBTITLE_BYTES) {
      throw new Error("Subtitle payload exceeds 10 MiB limit");
    }
    const text = (
      typeof segment === "string" ? segment : Buffer.from(segment).toString("utf8")
    ).replace(/^\uFEFF/, "");
    for (const cue of parseWebVtt(text)) {
      const normalizedText = normalizeCueText(cue.text);
      if (!normalizedText || cue.endMs <= cue.startMs) continue;
      const key = `${cue.startMs}:${cue.endMs}:${normalizedText}`;
      if (seen.has(key)) continue;
      seen.add(key);
      allCues.push({ startMs: cue.startMs, endMs: cue.endMs, text: normalizedText });
    }
  }

  allCues.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return renderSrt(allCues);
}
