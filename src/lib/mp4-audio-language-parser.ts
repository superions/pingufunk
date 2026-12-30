import { normalizeAudioChannelsTag } from "@/lib/hls-manifest";
import type { SourceMediaCodecs } from "@/types/source-media";

export class UnsupportedMetadata extends Error {}

export interface Mp4MediaFacts {
  audioLanguage: string | null;
  videoDimensions: { width: number; height: number } | null;
  mediaCodecs?: SourceMediaCodecs;
}

export interface Mp4BoxRangeReader {
  read(start: number, size: number): Promise<Buffer>;
  hasCachedRange(start: number, size: number): boolean;
  assertWithinBudget(): void;
}

interface IsoBoxHeader {
  type: string;
  start: number;
  end: number;
}

/**
 * Parse ISO-BMFF `moov` track headers (`hdlr`, `mdhd`, `stsd`) from a bounded range reader.
 * Sample tables (`stts`/`ctts`/`stsz`/`stco`) can span many MiB in feature-length MP4s and are
 * skipped once `stsd` is read so subsequent audio `trak` headers remain within the 6-window cap.
 */
export async function parseMp4MoovFacts(
  total: number,
  reader: Mp4BoxRangeReader,
  includeDimensions: boolean
): Promise<Mp4MediaFacts | null> {
  let boxes = 0;

  async function headerAt(start: number, parentEnd: number): Promise<IsoBoxHeader> {
    if (++boxes > 4096 || parentEnd - start < 8) throw new UnsupportedMetadata();
    const data = await reader.read(start, 8);
    let size = data.readUInt32BE(0);
    let header = 8;
    if (size === 1) {
      if (parentEnd - start < 16) throw new UnsupportedMetadata();
      const extended = (await reader.read(start + 8, 8)).readBigUInt64BE(0);
      if (extended > BigInt(Number.MAX_SAFE_INTEGER)) throw new UnsupportedMetadata();
      size = Number(extended);
      header = 16;
    }
    if (size < header || size > parentEnd - start) throw new UnsupportedMetadata();
    return { type: data.toString("ascii", 4, 8), start: start + header, end: start + size };
  }

  async function fields(start: number, end: number): Promise<IsoBoxHeader[]> {
    const result: IsoBoxHeader[] = [];
    while (start < end) {
      const current = await headerAt(start, end);
      result.push(current);
      start = current.end;
    }
    return result;
  }

  async function inspectVideoStsd(metadata: IsoBoxHeader[]): Promise<{
    dimensions: { width: number; height: number } | null;
    videoCodec?: SourceMediaCodecs["videoCodec"];
  }> {
    try {
      const minf = metadata.filter((b) => b.type === "minf");
      if (minf.length !== 1) return { dimensions: null };
      const stbl = (await fields(minf[0].start, minf[0].end)).filter((b) => b.type === "stbl");
      if (stbl.length !== 1) return { dimensions: null };
      let stsdBox: IsoBoxHeader | null = null;
      for (let cursor = stbl[0].start; cursor < stbl[0].end;) {
        if (stsdBox && !reader.hasCachedRange(cursor, 8)) break;
        const current = await headerAt(cursor, stbl[0].end);
        cursor = current.end;
        if (current.type === "stsd") {
          if (stsdBox) return { dimensions: null };
          stsdBox = current;
        }
      }
      if (!stsdBox || stsdBox.end - stsdBox.start < 8) return { dimensions: null };
      const description = await reader.read(stsdBox.start, 8);
      // FullBox v0, one VisualSampleEntry. Multiple/changing descriptions stay unknown.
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
      const dimensions = await reader.read(entry.start + 24, 4);
      const width = dimensions.readUInt16BE(0);
      const height = dimensions.readUInt16BE(2);
      return {
        dimensions: width > 0 && height > 0 ? { width, height } : null,
        ...(videoCodec ? { videoCodec } : {}),
      };
    } catch (error) {
      if (!(error instanceof UnsupportedMetadata)) throw error;
      return { dimensions: null };
    }
  }

  async function inspectAudioStsd(metadata: IsoBoxHeader[]): Promise<{
    audioCodec?: SourceMediaCodecs["audioCodec"];
    audioChannels?: SourceMediaCodecs["audioChannels"];
  }> {
    try {
      const minf = metadata.filter((b) => b.type === "minf");
      if (minf.length !== 1 || !reader.hasCachedRange(minf[0].start, 8)) return {};
      const stbl = (await fields(minf[0].start, minf[0].end)).filter((b) => b.type === "stbl");
      if (stbl.length !== 1) return {};
      let stsdBox: IsoBoxHeader | null = null;
      for (let cursor = stbl[0].start; cursor < stbl[0].end;) {
        if (!reader.hasCachedRange(cursor, 8)) break;
        const current = await headerAt(cursor, stbl[0].end);
        cursor = current.end;
        if (current.type === "stsd") {
          if (stsdBox) return {};
          stsdBox = current;
          break;
        }
      }
      if (
        !stsdBox ||
        stsdBox.end - stsdBox.start < 28 ||
        !reader.hasCachedRange(stsdBox.start, 28)
      ) {
        return {};
      }
      const description = await reader.read(stsdBox.start, 8);
      if (description.readUInt32BE(0) !== 0 || description.readUInt32BE(4) !== 1) return {};
      const entry = await headerAt(stsdBox.start + 8, stsdBox.end);
      if (entry.end - entry.start < 20 || !reader.hasCachedRange(entry.start, 20)) return {};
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
      const channelCount = (await reader.read(entry.start + 16, 2)).readUInt16BE(0);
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

  for (let offset = 0; offset < total;) {
    const current = await headerAt(offset, total);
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
      if (media.length !== 1) return null;
      const metadata = await fields(media[0].start, media[0].end);
      const handlers = metadata.filter((b) => b.type === "hdlr");
      if (handlers.length !== 1 || handlers[0].end - handlers[0].start < 12) return null;
      const handler = (await reader.read(handlers[0].start + 8, 4)).toString("ascii");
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
      if (headers.length !== 1 || headers[0].end === headers[0].start) return null;
      const version = (await reader.read(headers[0].start, 1))[0];
      const languageOffset = version === 0 ? 20 : version === 1 ? 32 : -1;
      if (languageOffset < 0 || headers[0].end - headers[0].start < languageOffset + 4) {
        return null;
      }
      const packed = (await reader.read(headers[0].start + languageOffset, 2)).readUInt16BE(0);
      const letters = [10, 5, 0].map((shift) => (packed >> shift) & 31);
      if (packed & 0x8000 || letters.some((letter) => letter < 1 || letter > 26)) return null;
      const code = String.fromCharCode(...letters.map((letter) => letter + 96));
      let language: string | null = null;
      if (!["und", "mul", "zxx"].includes(code)) {
        try {
          language = new Intl.Locale(code).language;
        } catch {
          return null;
        }
      }
      languages.push(language);
      const audioInfo = await inspectAudioStsd(metadata);
      if (audioInfo.audioCodec && !detectedAudioCodec) detectedAudioCodec = audioInfo.audioCodec;
      if (audioInfo.audioChannels && !detectedAudioChannels) {
        detectedAudioChannels = audioInfo.audioChannels;
      }
    }

    reader.assertWithinBudget();
    const mediaCodecs: SourceMediaCodecs | undefined =
      detectedVideoCodec || detectedAudioCodec || detectedAudioChannels
        ? {
            ...(detectedVideoCodec ? { videoCodec: detectedVideoCodec } : {}),
            ...(detectedAudioCodec ? { audioCodec: detectedAudioCodec } : {}),
            ...(detectedAudioChannels ? { audioChannels: detectedAudioChannels } : {}),
          }
        : undefined;
    return {
      audioLanguage:
        languages.length && languages.every((language) => language && language === languages[0])
          ? languages[0]
          : null,
      videoDimensions: videos.length === 1 ? videos[0] : null,
      ...(mediaCodecs ? { mediaCodecs } : {}),
    };
  }
  return null;
}
