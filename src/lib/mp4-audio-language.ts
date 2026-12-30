import { readBoundedProviderBytes } from "./bounded-provider-json";
import { createHash } from "node:crypto";
import { FetchBudgetError, fetchWithRetry, type HttpRequestBudget } from "./fetch-retry";
import { isPrivateOrLoopbackHostname } from "./ip-safety";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import { normalizeAudioChannelsTag } from "@/lib/hls-manifest";
import type { SourceMediaCodecs } from "@/types/source-media";
import { LRUCache } from "lru-cache";

const MAX_BYTES = 1024 * 1024;
const hosts = new Set([
  "rodlzdf-a.akamaihd.net",
  "nrodlzdf-a.akamaihd.net",
  "ctv-videos.daserste.de",
]);

function isArteProgressiveMp4Path(url: URL): boolean {
  return !url.hash && /\/\d{6}-\d{3}-[A-Z]_/.test(url.pathname);
}

/** Only known public progressive CDNs; no arbitrary URL, private host, redirect or credentials. */
export function isProbeableMp4(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !isPrivateOrLoopbackHostname(url.hostname) &&
      (hosts.has(url.hostname) || isArteProgressiveMp4Path(url)) &&
      /\.mp4$/i.test(url.pathname)
    );
  } catch {
    return false;
  }
}

class UnsupportedMetadata extends Error {}
class AssetVersionChanged extends Error {}

export interface Mp4MediaFacts {
  audioLanguage: string | null;
  videoDimensions: { width: number; height: number } | null;
  mediaCodecs?: SourceMediaCodecs;
}
const unknownFacts = (): Mp4MediaFacts => {
  recordDecision("language", "language_unknown", "missing");
  recordDecision("rendition", "rendition_unverified", "missing");
  return { audioLanguage: null, videoDimensions: null };
};

/** Server-owned fingerprint includes provider/credentials, instance and parser generation. */
export interface Mp4ProofContext {
  fingerprint: string;
  isCurrent: () => boolean;
}
interface AssetProof {
  facts: Mp4MediaFacts;
  fingerprint: string;
  validator: string;
  total: number;
  expiresAt: number;
}
interface ProbeFlight {
  promise: Promise<Mp4MediaFacts>;
  fingerprint?: string;
  attempts: number;
  budget: HttpRequestBudget;
  charged: WeakSet<HttpRequestBudget>;
}
const proofs = new LRUCache<string, AssetProof>({ max: 256 });
const flights = new Map<string, ProbeFlight>();
const PARSER_VERSION = "mp4-tracks-v4";

function strongEtag(value: string | null): string | null {
  // Last-Modified alone is not a strong validator: shared CDN clock provenance
  // is unavailable. Do not combine ranges on a weak tag or a guessed date.
  return value !== null && value.length <= 256 && /^"[\x21\x23-\x7e]*"$/.test(value) ? value : null;
}

/** Coalesced consumers keep their own deadline and pay the actual range count. */
async function consumeFlight(
  flight: ProbeFlight,
  budget: HttpRequestBudget
): Promise<Mp4MediaFacts> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    budget.assertAvailable();
    const facts = await Promise.race([
      flight.promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new FetchBudgetError()),
          Math.max(0, budget.deadlineAt - Date.now())
        );
      }),
    ]);
    if (Date.now() >= budget.deadlineAt) throw new FetchBudgetError();
    return structuredClone(facts);
  } finally {
    if (timer) clearTimeout(timer);
    if (!flight.charged.has(budget)) {
      for (let attempt = 0; attempt < flight.attempts; attempt++) budget.takeAttempt();
      flight.charged.add(budget);
    }
  }
}

export async function probeMp4MediaFacts(
  url: string,
  budget: HttpRequestBudget,
  includeDimensions = true,
  contextOrAsset?: Mp4ProofContext | ((fingerprint: string) => void),
  signal?: AbortSignal,
  searchContext?: Mp4ProofContext
): Promise<Mp4MediaFacts> {
  const context = typeof contextOrAsset === "function" ? searchContext : contextOrAsset;
  const onVerifiedAsset = typeof contextOrAsset === "function" ? contextOrAsset : undefined;
  signal?.throwIfAborted();
  if (!isProbeableMp4(url) || context?.isCurrent() === false) return unknownFacts();
  if (!context)
    return readMp4MediaFacts(
      url,
      budget,
      includeDimensions,
      undefined,
      undefined,
      undefined,
      onVerifiedAsset,
      signal
    );
  const key = createHash("sha256")
    .update(JSON.stringify([PARSER_VERSION, context.fingerprint, url, includeDimensions]))
    .digest("hex");
  const pending = flights.get(key);
  if (pending) {
    const facts = await consumeFlight(pending, budget);
    if (context.isCurrent() && pending.fingerprint) onVerifiedAsset?.(pending.fingerprint);
    return context.isCurrent() ? facts : unknownFacts();
  }
  if (flights.size >= 128) return unknownFacts();
  const flight: ProbeFlight = {
    promise: Promise.resolve({ audioLanguage: null, videoDimensions: null }),
    attempts: 0,
    budget,
    charged: new WeakSet([budget]),
  };
  flight.promise = readMp4MediaFacts(
    url,
    budget,
    includeDimensions,
    key,
    context,
    () => {
      flight.attempts++;
    },
    (fingerprint) => {
      flight.fingerprint = fingerprint;
    },
    signal
  ).finally(() => {
    if (flights.get(key) === flight) flights.delete(key);
  });
  flights.set(key, flight);
  const facts = await flight.promise;
  if (context.isCurrent() && flight.fingerprint) onVerifiedAsset?.(flight.fingerprint);
  return facts;
}

/**
 * Up to six 1-MiB windows, seeking only by bounded, declared ISO-BMFF box sizes.
 * Sample tables (`stts`/`ctts`/`stsz`/`stco`) can make moov/trak many MiB long:
 * they are not language/dimension evidence and must not trigger extra seeks once
 * `stsd` is inspected. Every track header still has to be inspected, so an
 * incomplete/conflicting track or exceeding the bounded window cap stays unknown.
 */
async function readMp4MediaFacts(
  url: string,
  budget: HttpRequestBudget,
  includeDimensions = true,
  key?: string,
  context?: Mp4ProofContext,
  onAttempt?: () => void,
  onVerifiedAsset?: (fingerprint: string) => void,
  signal?: AbortSignal
): Promise<Mp4MediaFacts> {
  if (!isProbeableMp4(url)) return unknownFacts();
  let total: number | undefined;
  let validator: string | null = null;
  const windows: Array<{ start: number; data: Buffer }> = [];
  let requests = 0;
  let boxes = 0;
  function hasCachedRange(start: number, size: number): boolean {
    return windows.some(
      (window) => start >= window.start && start + size <= window.start + window.data.length
    );
  }
  async function read(start: number, size: number): Promise<Buffer> {
    if (Date.now() >= budget.deadlineAt) throw new FetchBudgetError();
    if (!Number.isSafeInteger(start) || start < 0 || size < 1 || size > MAX_BYTES)
      throw new UnsupportedMetadata();
    const cached = windows.find(
      (window) => start >= window.start && start + size <= window.start + window.data.length
    );
    if (cached) return cached.data.subarray(start - cached.start, start - cached.start + size);
    if (
      requests >= 6 ||
      budget.remainingAttempts === 0 ||
      (total !== undefined && start + size > total)
    )
      throw new UnsupportedMetadata();
    if (requests > 0 && !validator) throw new AssetVersionChanged();
    requests++;
    onAttempt?.();
    // Parent metadata may precede a trailer seek by a few bytes. Include that
    // small look-behind instead of spending a second overlapping 1-MiB window.
    const rangeStart = Math.max(0, start - Math.min(256, MAX_BYTES - size));
    const response = await fetchWithRetry(
      url,
      {
        signal,
        redirect: "error",
        headers: {
          Range: `bytes=${rangeStart}-${rangeStart + MAX_BYTES - 1}`,
          "Accept-Encoding": "identity",
          ...(requests > 1 && validator ? { "If-Range": validator } : {}),
        },
      },
      { requestBudget: budget, maxRetries: 0 }
    );
    if (response.status === 429 || response.status >= 500) {
      void response.body?.cancel().catch(() => {});
      throw new Error("Source evidence unavailable");
    }
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
    const encoding = response.headers.get("content-encoding");
    const currentValidator = strongEtag(response.headers.get("etag"));
    if (
      response.status !== 206 ||
      !range ||
      (encoding && encoding !== "identity") ||
      (requests > 1 && (!validator || currentValidator !== validator))
    ) {
      void response.body?.cancel().catch(() => {});
      throw new AssetVersionChanged();
    }
    const [from, end, length] = range.slice(1).map(Number);
    if (
      ![from, end, length].every(Number.isSafeInteger) ||
      from !== rangeStart ||
      end < from ||
      end >= length ||
      end - from + 1 > MAX_BYTES ||
      (total !== undefined && length !== total)
    ) {
      void response.body?.cancel().catch(() => {});
      throw new AssetVersionChanged();
    }
    total = length;
    if (requests === 1) validator = currentValidator;
    const data = await readBoundedProviderBytes(response, budget.deadlineAt, MAX_BYTES);
    if (data.length !== end - from + 1 || data.length < start - from + size)
      throw new UnsupportedMetadata();
    windows.push({ start: from, data });
    return data.subarray(start - from, start - from + size);
  }

  async function headerAt(start: number, parentEnd: number) {
    if (++boxes > 4096 || parentEnd - start < 8) throw new UnsupportedMetadata();
    const data = await read(start, 8);
    let size = data.readUInt32BE(0);
    let header = 8;
    if (size === 1) {
      if (parentEnd - start < 16) throw new UnsupportedMetadata();
      const extended = (await read(start + 8, 8)).readBigUInt64BE(0);
      if (extended > BigInt(Number.MAX_SAFE_INTEGER)) throw new UnsupportedMetadata();
      size = Number(extended);
      header = 16;
    }
    if (size < header || size > parentEnd - start) throw new UnsupportedMetadata();
    return { type: data.toString("ascii", 4, 8), start: start + header, end: start + size };
  }

  async function fields(start: number, end: number) {
    const result = [];
    while (start < end) {
      const current = await headerAt(start, end);
      result.push(current);
      start = current.end;
    }
    return result;
  }

  async function inspectVideoStsd(metadata: Awaited<ReturnType<typeof fields>>): Promise<{
    dimensions: { width: number; height: number } | null;
    videoCodec?: SourceMediaCodecs["videoCodec"];
  }> {
    try {
      const minf = metadata.filter((b) => b.type === "minf");
      if (minf.length !== 1) return { dimensions: null };
      const stbl = (await fields(minf[0].start, minf[0].end)).filter((b) => b.type === "stbl");
      if (stbl.length !== 1) return { dimensions: null };
      let stsdBox: Awaited<ReturnType<typeof headerAt>> | null = null;
      for (let cursor = stbl[0].start; cursor < stbl[0].end;) {
        // Sample tables (stts/ctts/stsz/stco) can span many MiB in feature-length MP4s.
        // Once stsd is found, stop scanning further stbl siblings once they leave
        // cached windows so subsequent audio trak headers are reached within budget.
        if (stsdBox && !hasCachedRange(cursor, 8)) break;
        const current = await headerAt(cursor, stbl[0].end);
        cursor = current.end;
        if (current.type === "stsd") {
          if (stsdBox) return { dimensions: null };
          stsdBox = current;
        }
      }
      if (!stsdBox || stsdBox.end - stsdBox.start < 8) return { dimensions: null };
      const description = await read(stsdBox.start, 8);
      // FullBox v0, one VisualSampleEntry. Multiple/changing descriptions are unknown.
      if (description.readUInt32BE(0) !== 0 || description.readUInt32BE(4) !== 1) {
        return { dimensions: null };
      }
      const entry = await headerAt(stsdBox.start + 8, stsdBox.end);
      if (
        entry.end !== stsdBox.end ||
        !["avc1", "avc3", "hvc1", "hev1", "vp09", "av01", "mp4v"].includes(entry.type) ||
        entry.end - entry.start < 78
      ) {
        return { dimensions: null };
      }
      const videoCodec: SourceMediaCodecs["videoCodec"] | undefined =
        entry.type === "hvc1" || entry.type === "hev1"
          ? "hevc"
          : entry.type === "av01"
            ? "av1"
            : entry.type === "vp09"
              ? "vp9"
              : entry.type === "avc1" || entry.type === "avc3"
                ? "h264"
                : undefined;
      const dimensions = await read(entry.start + 24, 4);
      const width = dimensions.readUInt16BE(0),
        height = dimensions.readUInt16BE(2);
      return {
        dimensions: width > 0 && height > 0 ? { width, height } : null,
        ...(videoCodec ? { videoCodec } : {}),
      };
    } catch (error) {
      if (!(error instanceof UnsupportedMetadata)) throw error;
      return { dimensions: null };
    }
  }

  async function inspectAudioStsd(metadata: Awaited<ReturnType<typeof fields>>): Promise<{
    audioCodec?: SourceMediaCodecs["audioCodec"];
    audioChannels?: SourceMediaCodecs["audioChannels"];
  }> {
    try {
      const minf = metadata.filter((b) => b.type === "minf");
      if (minf.length !== 1) return {};
      if (!hasCachedRange(minf[0].start, 8)) return {};
      const stbl = (await fields(minf[0].start, minf[0].end)).filter((b) => b.type === "stbl");
      if (stbl.length !== 1) return {};
      let stsdBox: Awaited<ReturnType<typeof headerAt>> | null = null;
      for (let cursor = stbl[0].start; cursor < stbl[0].end;) {
        if (!hasCachedRange(cursor, 8)) break;
        const current = await headerAt(cursor, stbl[0].end);
        cursor = current.end;
        if (current.type === "stsd") {
          if (stsdBox) return {};
          stsdBox = current;
          break;
        }
      }
      if (!stsdBox || stsdBox.end - stsdBox.start < 28 || !hasCachedRange(stsdBox.start, 28)) {
        return {};
      }
      const description = await read(stsdBox.start, 8);
      if (description.readUInt32BE(0) !== 0 || description.readUInt32BE(4) !== 1) return {};
      const entry = await headerAt(stsdBox.start + 8, stsdBox.end);
      if (entry.end - entry.start < 20 || !hasCachedRange(entry.start, 20)) return {};
      const audioCodec: SourceMediaCodecs["audioCodec"] | undefined =
        entry.type === "ec-3"
          ? "eac3"
          : entry.type === "ac-3"
            ? "ac3"
            : entry.type === "Opus"
              ? "opus"
              : entry.type === "mp4a"
                ? "aac"
                : undefined;
      // ISO-BMFF AudioSampleEntry: reserved[6] (6) + data_ref_idx (2) + reserved[2] (8) => channelcount @ +16.
      const channelCount = (await read(entry.start + 16, 2)).readUInt16BE(0);
      const audioChannels =
        channelCount >= 1 && channelCount <= 16
          ? normalizeAudioChannelsTag(channelCount)
          : undefined;
      return {
        ...(audioCodec ? { audioCodec } : {}),
        ...(audioChannels ? { audioChannels } : {}),
      };
    } catch (error) {
      if (!(error instanceof UnsupportedMetadata)) throw error;
      return {};
    }
  }

  try {
    await read(0, 8);
    if (key) {
      const cached = proofs.get(key);
      // Every temporal hit still validates a fresh bounded first range. A
      // rotated signed URL, missing/changed validator or expired context is a miss.
      if (
        cached &&
        validator &&
        cached.validator === validator &&
        cached.total === total &&
        Date.now() < cached.expiresAt &&
        context?.isCurrent() &&
        Date.now() < budget.deadlineAt
      ) {
        onVerifiedAsset?.(cached.fingerprint);
        return structuredClone(cached.facts);
      }
      proofs.delete(key);
    }
    for (let offset = 0; offset < total!;) {
      const current = await headerAt(offset, total!);
      offset = current.end;
      if (current.type !== "moov") continue;
      const languages: Array<string | null> = [];
      const videos: Array<{ width: number; height: number } | null> = [];
      let detectedVideoCodec: SourceMediaCodecs["videoCodec"];
      let detectedAudioCodec: SourceMediaCodecs["audioCodec"];
      let detectedAudioChannels: SourceMediaCodecs["audioChannels"];
      for (const track of (await fields(current.start, current.end)).filter(
        (b) => b.type === "trak"
      )) {
        const media = (await fields(track.start, track.end)).filter((b) => b.type === "mdia");
        if (media.length !== 1) return unknownFacts();
        const metadata = await fields(media[0].start, media[0].end);
        const handlers = metadata.filter((b) => b.type === "hdlr");
        if (handlers.length !== 1 || handlers[0].end - handlers[0].start < 12)
          return unknownFacts();
        const handler = (await read(handlers[0].start + 8, 4)).toString("ascii");
        if (handler === "vide") {
          if (includeDimensions) {
            const inspected = await inspectVideoStsd(metadata);
            videos.push(inspected.dimensions);
            if (inspected.videoCodec && !detectedVideoCodec) {
              detectedVideoCodec = inspected.videoCodec;
            }
          }
          continue;
        }
        if (handler !== "soun") continue;
        const headers = metadata.filter((b) => b.type === "mdhd");
        if (headers.length !== 1 || headers[0].end === headers[0].start) return unknownFacts();
        const version = (await read(headers[0].start, 1))[0];
        const languageOffset = version === 0 ? 20 : version === 1 ? 32 : -1;
        if (languageOffset < 0 || headers[0].end - headers[0].start < languageOffset + 4)
          return unknownFacts();
        const packed = (await read(headers[0].start + languageOffset, 2)).readUInt16BE(0);
        const letters = [10, 5, 0].map((shift) => (packed >> shift) & 31);
        if (packed & 0x8000 || letters.some((letter) => letter < 1 || letter > 26))
          return unknownFacts();
        const code = String.fromCharCode(...letters.map((letter) => letter + 96));
        let language: string | null = null;
        if (!["und", "mul", "zxx"].includes(code)) {
          try {
            language = new Intl.Locale(code).language;
          } catch {
            return unknownFacts();
          }
        }
        languages.push(language);
        const audioInfo = await inspectAudioStsd(metadata);
        if (audioInfo.audioCodec && !detectedAudioCodec) detectedAudioCodec = audioInfo.audioCodec;
        if (audioInfo.audioChannels && !detectedAudioChannels) {
          detectedAudioChannels = audioInfo.audioChannels;
        }
      }
      if (Date.now() >= budget.deadlineAt) throw new FetchBudgetError();
      const mediaCodecs: SourceMediaCodecs | undefined =
        detectedVideoCodec || detectedAudioCodec || detectedAudioChannels
          ? {
              ...(detectedVideoCodec ? { videoCodec: detectedVideoCodec } : {}),
              ...(detectedAudioCodec ? { audioCodec: detectedAudioCodec } : {}),
              ...(detectedAudioChannels ? { audioChannels: detectedAudioChannels } : {}),
            }
          : undefined;
      const facts: Mp4MediaFacts = {
        audioLanguage:
          languages.length && languages.every((language) => language && language === languages[0])
            ? languages[0]
            : null,
        videoDimensions: videos.length === 1 ? videos[0] : null,
        ...(mediaCodecs ? { mediaCodecs } : {}),
      };
      if (context?.isCurrent() === false) return unknownFacts();
      const fingerprint = createHash("sha256")
        .update(
          JSON.stringify([
            validator,
            total,
            windows.map((window) => [
              window.start,
              createHash("sha256").update(window.data).digest("hex"),
            ]),
          ])
        )
        .digest("hex");
      onVerifiedAsset?.(fingerprint);
      const ttl = key ? 300_000 : 0;
      if (key && validator && total && ttl > 0 && (facts.audioLanguage || facts.videoDimensions))
        proofs.set(key, {
          facts: structuredClone(facts),
          fingerprint,
          validator,
          total,
          expiresAt: Date.now() + ttl,
        });
      return facts;
    }
  } catch (error) {
    if (!(error instanceof UnsupportedMetadata) && !(error instanceof AssetVersionChanged))
      throw error;
    if (key) proofs.delete(key);
    recordDecision("rendition", "rendition_unverified", "missing");
  }
  return unknownFacts();
}
