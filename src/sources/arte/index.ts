import { HttpRequestBudget } from "@/lib/fetch-retry";
import { isProbeableMp4, probeMp4MediaFacts } from "@/lib/mp4-audio-language";
import { resolveStreamingProxyUrl } from "@/lib/proxy-routing";
import type { ApiResultItem } from "@/types";
import {
  DEFAULT_HTTP_ENRICHMENT_PROFILE,
  inferDirectSubtitleFormat,
  type ResolvedStream,
  type SourceEnrichmentContext,
  type SourceFacts,
  type SourceModule,
  type SourceSubtitleTrack,
} from "../types";
import { mediaSourceIdentity } from "../enrichment-store";
import {
  arteHlsAudioMetadata,
  arteVideoId,
  inspectArteHls,
  isArteHls,
  isArteProgressiveUrl,
  parseArteHls,
  parseArteProgressiveEdition,
  parseArteVersion,
  resolveArteHls,
} from "./hls";
import {
  arteConfigLanguage,
  artePlayerSchema as playerSchema,
  fetchArteRightsAvailability,
  resolveArteSeriesEditions,
} from "./player";
import { fetchWithRetry } from "@/lib/fetch-retry";
import { readBoundedProviderJson } from "@/lib/bounded-provider-json";
import { sourceInstant, type SourceAvailability } from "@/lib/content-dates";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import { stableUrlIdentity } from "@/lib/language-editions";
import { isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import { normalizeLanguageIso639_1 } from "@/lib/languages";

export {
  arteVideoId,
  parseArteProgressiveEdition,
  arteHlsAudioMetadata,
  isArteHls,
  parseArteHls,
  resolveArteSeriesEditions,
};

function isSafeDirectSubtitleUrl(raw: string): boolean {
  if (!raw || /\s/.test(raw)) return false;
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !isPrivateOrLoopbackHostname(url.hostname) &&
      !/\.m3u8$/i.test(url.pathname)
    );
  } catch {
    return false;
  }
}

function extractDirectArteSubtitle(
  item: ApiResultItem,
  hohLanguages: string[] = []
): SourceSubtitleTrack[] {
  const url = item.url_subtitle?.trim();
  if (!url || !isSafeDirectSubtitleUrl(url)) return [];
  const hearingImpaired = hohLanguages.includes("de");
  return [
    {
      url,
      language: "deu",
      format: inferDirectSubtitleFormat(url),
      ...(hearingImpaired ? { hearingImpaired: true } : {}),
    },
  ];
}

function mergeSubtitleLanguages(
  declared: string[],
  directTracks: SourceSubtitleTrack[],
  extraSingle?: string | null
): string[] {
  const set = new Set<string>();
  for (const lang of declared) {
    const iso1 = normalizeLanguageIso639_1(lang);
    if (iso1 && iso1 !== "und" && iso1 !== "multi") set.add(iso1);
  }
  for (const track of directTracks) {
    const iso1 = normalizeLanguageIso639_1(track.language);
    if (iso1 && iso1 !== "und" && iso1 !== "multi") set.add(iso1);
  }
  if (extraSingle) {
    const iso1 = normalizeLanguageIso639_1(extraSingle);
    if (iso1 && iso1 !== "und" && iso1 !== "multi") set.add(iso1);
  }
  return [...set];
}

export const arteSource: SourceModule = {
  id: "arte",
  displayName: "ARTE",
  name: "ARTE Mediathek",
  description: "ARTE Player v2 & Multi-Audio HLS Manifeste",
  supportsStreaming: true,
  enrichmentProfile: DEFAULT_HTTP_ENRICHMENT_PROFILE,
  canaryChannels: ["arte"],
  matches(item: ApiResultItem): boolean {
    if (arteVideoId(item.url_website) !== null) return true;
    const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
    return urls.some((url) => isArteHls(url) || isArteProgressiveUrl(url));
  },
  async enrich(item: ApiResultItem, ctx: SourceEnrichmentContext): Promise<SourceFacts | null> {
    const id = arteVideoId(item.url_website);
    const configLang = arteConfigLanguage(item.url_website);
    const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
    const hlsUrl = urls.find((url) => isArteHls(url, id ?? undefined));
    if (hlsUrl) {
      const budget = ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 5_000);
      const parsed = await inspectArteHls(hlsUrl, budget, ctx.signal);
      const rights = id
        ? await fetchArteRightsAvailability(id, urls, budget, ctx.signal, configLang)
        : null;
      if (rights && (rights.geoblocked || rights.expired)) {
        recordDecision("availability", "rights_expired", "unavailable");
        return {
          sourceModule: "arte",
          audioLanguage: null,
          originalVersion: false,
          audioDescription: false,
          signLanguage: false,
          clearSpeech: false,
          availableUntil: rights.availableUntil,
          ...(rights.sourceAvailability ? { sourceAvailability: rights.sourceAvailability } : {}),
          status: "unavailable",
        };
      }
      const directSubtitles = extractDirectArteSubtitle(item, parsed.hohSubtitleLanguages);
      const subtitleTracks: SourceSubtitleTrack[] = [...directSubtitles];
      const seenSubKeys = new Set(
        directSubtitles.map(
          (t) => `${t.language}:${Boolean(t.hearingImpaired)}:${Boolean(t.forced)}`
        )
      );
      for (const hlsSub of parsed.subtitleTracks) {
        const key = `${hlsSub.language}:${Boolean(hlsSub.hearingImpaired)}:${Boolean(hlsSub.forced)}`;
        if (seenSubKeys.has(key)) continue;
        seenSubKeys.add(key);
        subtitleTracks.push(hlsSub);
        if (subtitleTracks.length >= 6) break;
      }
      const subtitleLanguages = mergeSubtitleLanguages(parsed.subtitleLanguages, subtitleTracks);
      const audioTracks = parsed.secondaryAudio
        ? [
            ...(parsed.audioLanguage
              ? [{ language: parsed.audioLanguage, kind: "standard" as const }]
              : []),
            {
              language: parsed.secondaryAudio.language,
              kind: "original" as const,
              ...(parsed.secondaryAudio.title ? { label: parsed.secondaryAudio.title } : {}),
              url: parsed.secondaryAudio.url,
            },
          ]
        : [];
      const extraPayload: Record<string, unknown> = {};
      if (parsed.bandwidthBps && parsed.bandwidthBps > 0) {
        extraPayload.bandwidthBps = parsed.bandwidthBps;
      }
      if (subtitleTracks.length > 0) {
        extraPayload.subtitleTracks = subtitleTracks;
      }
      if (audioTracks.length > 0) {
        extraPayload.audioTracks = audioTracks;
      }
      return {
        sourceModule: "arte",
        audioLanguage: parsed.audioLanguage,
        ...(subtitleLanguages[0] ? { subtitleLanguage: subtitleLanguages[0] } : {}),
        ...(subtitleLanguages.length > 0 ? { subtitleLanguages } : {}),
        ...(subtitleTracks.length > 0 ? { subtitleTracks } : {}),
        ...(audioTracks.length > 0 ? { audioTracks } : {}),
        originalVersion: parsed.originalVersion,
        audioDescription: parsed.audioDescription,
        signLanguage: false,
        clearSpeech: parsed.clearSpeech,
        width: parsed.width,
        height: parsed.height,
        videoDimensions: [{ url: hlsUrl, width: parsed.width, height: parsed.height }],
        ...(rights?.availableUntil ? { availableUntil: rights.availableUntil } : {}),
        ...(rights?.sourceAvailability ? { sourceAvailability: rights.sourceAvailability } : {}),
        ...(id ? { verifiedProviderItemId: { sourceModule: "arte", id } } : {}),
        ...(Object.keys(extraPayload).length > 0
          ? { extraJson: JSON.stringify(extraPayload) }
          : {}),
        status: "ok",
      };
    }

    const progressive = urls.find((url) => isArteProgressiveUrl(url));
    if (progressive) {
      const edition = parseArteProgressiveEdition(progressive, id ?? undefined);
      if (edition?.audioLanguage) {
        const budget = ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 4_000);
        const rights = id
          ? await fetchArteRightsAvailability(id, urls, budget, ctx.signal, configLang)
          : null;
        if (rights && (rights.geoblocked || rights.expired)) {
          recordDecision("availability", "rights_expired", "unavailable");
          return {
            sourceModule: "arte",
            audioLanguage: null,
            originalVersion: false,
            audioDescription: false,
            signLanguage: false,
            clearSpeech: false,
            availableUntil: rights.availableUntil,
            ...(rights.sourceAvailability ? { sourceAvailability: rights.sourceAvailability } : {}),
            status: "unavailable",
          };
        }
        let dim: { width: number; height: number } | null = null;
        if (isProbeableMp4(progressive)) {
          try {
            const proxyUrl = await resolveStreamingProxyUrl("default", progressive);
            const probed = await probeMp4MediaFacts(
              progressive,
              budget,
              true,
              undefined,
              ctx.signal,
              undefined,
              proxyUrl
            );
            dim = probed.videoDimensions;
          } catch {
            /* Keep filename-derived edition even when range probe is unavailable. */
          }
        }
        const canAttachDualAudio =
          edition.audioLanguage === "de" &&
          !edition.originalVersion &&
          !edition.audioDescription &&
          Boolean(rights?.secondaryMp4Track);
        const audioTracks = canAttachDualAudio ? [rights!.secondaryMp4Track!] : [];
        const extraPayload: Record<string, unknown> = {};
        if (audioTracks.length > 0) extraPayload.audioTracks = audioTracks;
        return {
          sourceModule: "arte",
          audioLanguage: edition.audioLanguage,
          subtitleLanguage: edition.subtitleLanguage,
          ...(audioTracks.length > 0 ? { audioTracks } : {}),
          originalVersion: edition.originalVersion,
          audioDescription: edition.audioDescription,
          signLanguage: false,
          clearSpeech: false,
          width: dim?.width ?? null,
          height: dim?.height ?? null,
          ...(dim ? { videoDimensions: [{ url: progressive, ...dim }] } : {}),
          ...(rights?.availableUntil ? { availableUntil: rights.availableUntil } : {}),
          ...(rights?.sourceAvailability ? { sourceAvailability: rights.sourceAvailability } : {}),
          ...(id ? { verifiedProviderItemId: { sourceModule: "arte", id } } : {}),
          ...(Object.keys(extraPayload).length > 0
            ? { extraJson: JSON.stringify(extraPayload) }
            : {}),
          ...(edition.audioLanguage === "de" && id
            ? {
                sourceAudioEvidence: {
                  provider: "arte_hbbtv",
                  videoId: id,
                  language: "de",
                  mediaIdentity: mediaSourceIdentity(progressive),
                },
              }
            : {}),
          status: "ok",
        };
      }
    }

    // Fallback to ARTE Player v2 API (no HbbTV OPA v3 404 endpoint).
    if (!id) return null;
    const budget = ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 5_000);
    const response = await fetchWithRetry(
      `https://api.arte.tv/api/player/v2/config/${configLang}/${id}`,
      { headers: { Accept: "application/json" }, ...(ctx.signal ? { signal: ctx.signal } : {}) },
      { requestBudget: budget, maxRetries: 0 }
    );
    if (response.status === 404 || response.status === 410) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`ARTE Player v2 returned HTTP ${response.status}`);
    }
    const parsed = playerSchema.safeParse(
      await readBoundedProviderJson(response, budget.deadlineAt, 1024 * 1024, ctx.signal)
    );
    if (!parsed.success) return null;
    const attrs = parsed.data.data.attributes;
    if (attrs.metadata.providerId !== id) return null;
    const checkedAt = Date.now() / 1000;
    const beginsAt = sourceInstant(attrs.rights?.begin);
    const endsAt = sourceInstant(attrs.rights?.end);
    const geoblocked = Boolean(attrs.restriction?.geoblocking?.restrictedArea);
    const expired = endsAt !== null && endsAt <= checkedAt;
    const sourceAvailability: SourceAvailability | undefined =
      beginsAt !== null || endsAt !== null
        ? {
            state: "declared_rights",
            provenance: "arte_player",
            checkedAt,
            beginsAt,
            endsAt,
            urls: [...new Set([...urls, ...attrs.streams.map((s) => s.url)])].slice(0, 200),
          }
        : undefined;
    if (geoblocked || expired) {
      recordDecision("availability", "rights_expired", "unavailable");
      return {
        sourceModule: "arte",
        audioLanguage: null,
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        availableUntil: endsAt !== null ? new Date(endsAt * 1000) : null,
        ...(sourceAvailability ? { sourceAvailability } : {}),
        status: "unavailable",
      };
    }
    const matchedStream =
      attrs.streams.find((stream) =>
        urls.some((u) => stableUrlIdentity(u) === stableUrlIdentity(stream.url))
      ) ?? attrs.streams[0];
    if (!matchedStream) return null;
    const version = parseArteVersion(matchedStream.versions[0].eStat.ml5);
    if (!version?.audioLanguage) return null;
    const width = typeof matchedStream.width === "number" ? matchedStream.width : null;
    const height = typeof matchedStream.height === "number" ? matchedStream.height : null;
    return {
      sourceModule: "arte",
      audioLanguage: version.audioLanguage,
      subtitleLanguage: version.subtitleLanguage,
      originalVersion: version.originalVersion,
      audioDescription: version.audioDescription,
      signLanguage: false,
      clearSpeech: false,
      width,
      height,
      ...(width && height && urls[0] ? { videoDimensions: [{ url: urls[0], width, height }] } : {}),
      availableUntil: endsAt !== null ? new Date(endsAt * 1000) : null,
      ...(sourceAvailability ? { sourceAvailability } : {}),
      verifiedProviderItemId: { sourceModule: "arte", id },
      status: "ok",
    };
  },
  async enrichRenditions(
    item: ApiResultItem,
    ctx: SourceEnrichmentContext
  ): Promise<ApiResultItem[] | null> {
    const id = arteVideoId(item.url_website);
    const slots = ["url_video_hd", "url_video", "url_video_low"] as const;
    const activeSlots = slots.filter((slot) => Boolean(item[slot]));
    if (activeSlots.length === 0) return null;
    // HLS manifests and filename-coded progressive MP4s are enriched via `arteSource.enrich`
    // directly so single-slot ARTE items make at most one upstream call, even without a website ID.
    if (
      activeSlots.some(
        (slot) => isArteHls(item[slot], id ?? undefined) || isArteProgressiveUrl(item[slot])
      )
    ) {
      const facts = await arteSource.enrich(item, ctx);
      if (!facts) return null;
      if (facts.status === "unavailable") {
        ctx.onUnavailableFacts?.(facts);
        return [];
      }
      let bandwidthBps: number | undefined;
      if (facts.extraJson) {
        try {
          const parsedExtra = JSON.parse(facts.extraJson) as { bandwidthBps?: unknown };
          if (typeof parsedExtra.bandwidthBps === "number" && parsedExtra.bandwidthBps > 0) {
            bandwidthBps = parsedExtra.bandwidthBps;
          }
        } catch {
          bandwidthBps = undefined;
        }
      }
      return [
        {
          ...item,
          ...(facts.audioLanguage !== null ? { audioLanguage: facts.audioLanguage } : {}),
          ...(facts.subtitleLanguage ? { subtitleLanguage: facts.subtitleLanguage } : {}),
          ...(facts.subtitleLanguages?.length
            ? { subtitleLanguages: facts.subtitleLanguages }
            : {}),
          ...(facts.subtitleTracks?.length ? { sourceSubtitleTracks: facts.subtitleTracks } : {}),
          ...(facts.audioTracks?.length ? { sourceAudioTracks: facts.audioTracks } : {}),
          ...(bandwidthBps ? { bandwidthBps } : {}),
          ...(facts.originalVersion !== undefined
            ? { originalVersion: facts.originalVersion }
            : {}),
          ...(facts.audioDescription ? { audioDescription: true } : {}),
          ...(facts.signLanguage ? { signLanguage: true } : {}),
          ...(facts.clearSpeech ? { clearSpeech: true } : {}),
          ...(facts.videoDimensions?.length
            ? { sourceVideoDimensions: facts.videoDimensions }
            : {}),
          ...(facts.sourceAvailability ? { sourceAvailability: facts.sourceAvailability } : {}),
          ...(facts.sourceAudioEvidence ? { sourceAudioEvidence: facts.sourceAudioEvidence } : {}),
          ...(facts.verifiedProviderItemId
            ? { verifiedProviderItemId: facts.verifiedProviderItemId }
            : {}),
        },
      ];
    }

    if (!id) return null;

    const configLang = arteConfigLanguage(item.url_website);
    const budget = ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 5_000);
    const response = await fetchWithRetry(
      `https://api.arte.tv/api/player/v2/config/${configLang}/${id}`,
      { headers: { Accept: "application/json" }, ...(ctx.signal ? { signal: ctx.signal } : {}) },
      { requestBudget: budget, maxRetries: 0 }
    );
    if (response.status === 404 || response.status === 410) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`ARTE Player v2 returned HTTP ${response.status}`);
    }
    const parsed = playerSchema.safeParse(
      await readBoundedProviderJson(response, budget.deadlineAt, 1024 * 1024, ctx.signal)
    );
    if (!parsed.success) return null;
    const attrs = parsed.data.data.attributes;
    if (attrs.metadata.providerId !== id || attrs.streams.length === 0) return null;

    const checkedAt = Date.now() / 1000;
    const beginsAt = sourceInstant(attrs.rights?.begin);
    const endsAt = sourceInstant(attrs.rights?.end);
    const geoblocked = Boolean(attrs.restriction?.geoblocking?.restrictedArea);
    const expired = endsAt !== null && endsAt <= checkedAt;
    const sourceAvailability: SourceAvailability =
      beginsAt === null && endsAt === null
        ? { state: "unknown" }
        : {
            state: "declared_rights",
            provenance: "arte_player",
            checkedAt,
            beginsAt,
            endsAt,
            urls: attrs.streams.map((s) => s.url),
          };
    if (geoblocked || expired) {
      recordDecision("availability", "rights_expired", "unavailable");
      ctx.onUnavailableFacts?.({
        sourceModule: "arte",
        audioLanguage: null,
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        availableUntil: endsAt !== null ? new Date(endsAt * 1000) : null,
        ...(sourceAvailability.state === "declared_rights" ? { sourceAvailability } : {}),
        status: "unavailable",
      });
      return [];
    }

    const output: ApiResultItem[] = [];
    for (const slot of activeSlots) {
      const url = item[slot];
      const matching = attrs.streams.filter(
        (stream) => stableUrlIdentity(stream.url) === stableUrlIdentity(url)
      );
      if (matching.length === 0) continue;

      const parsedVersions = matching
        .map((stream) => parseArteVersion(stream.versions[0].eStat.ml5))
        .filter((v): v is NonNullable<ReturnType<typeof parseArteVersion>> =>
          Boolean(v?.audioLanguage)
        );
      if (parsedVersions.length === 0) continue;
      // Fail closed if conflicting language editions claim the exact same URL.
      const distinctLangs = new Set(parsedVersions.map((v) => v.audioLanguage));
      if (distinctLangs.size !== 1) continue;
      const version = parsedVersions[0];

      // Only report video dimensions when all stream entries for this URL agree on one resolution.
      const distinctDims = new Map<string, { width: number; height: number }>();
      for (const stream of matching) {
        if (
          typeof stream.width === "number" &&
          typeof stream.height === "number" &&
          Number.isFinite(stream.width) &&
          Number.isFinite(stream.height) &&
          stream.width > 0 &&
          stream.height > 0
        ) {
          distinctDims.set(`${stream.width}x${stream.height}`, {
            width: stream.width,
            height: stream.height,
          });
        }
      }
      const agreedDim = distinctDims.size === 1 ? [...distinctDims.values()][0] : undefined;

      output.push({
        ...item,
        url_video_hd: slot === "url_video_hd" ? url : "",
        url_video: slot === "url_video" ? url : "",
        url_video_low: slot === "url_video_low" ? url : "",
        audioLanguage: version.audioLanguage!,
        ...(version.subtitleLanguage ? { subtitleLanguage: version.subtitleLanguage } : {}),
        originalVersion: version.originalVersion,
        audioDescription: version.audioDescription,
        verifiedProviderItemId: { sourceModule: "arte", id },
        sourceAvailability,
        ...(agreedDim ? { sourceVideoDimensions: [{ url, ...agreedDim }] } : {}),
        ...(version.audioLanguage === "de"
          ? {
              sourceAudioEvidence: {
                provider: "arte_hbbtv" as const,
                videoId: id,
                language: "de" as const,
                mediaIdentity: mediaSourceIdentity(url),
              },
            }
          : {}),
      });
    }
    return output.length > 0 ? output : null;
  },
  async resolveStream(url, ctx): Promise<ResolvedStream | null> {
    if (!isArteHls(url)) return null;
    const resolved = await resolveArteHls(url, ctx.budget, ctx.signal, ctx.maxHeight);
    return {
      videoUrl: resolved.videoUrl,
      audioUrl: resolved.audioUrl,
      ...(resolved.audioLanguage ? { language: resolved.audioLanguage } : {}),
      width: resolved.width,
      height: resolved.height,
      originalVersion: resolved.originalVersion,
      clearSpeech: resolved.clearSpeech,
      ...(resolved.secondaryAudio ? { secondaryAudio: resolved.secondaryAudio } : {}),
      ...(resolved.subtitleTracks.length > 0 ? { subtitleTracks: resolved.subtitleTracks } : {}),
    };
  },
  async isEnabled() {
    return true;
  },
  async getStatus() {
    return { enabled: true, healthy: true };
  },
};
