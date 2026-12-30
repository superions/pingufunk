import { LRUCache } from "lru-cache";
import { createHash } from "node:crypto";
import { getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { externalCredential } from "@/lib/credential-settings";
import { cacheContextEpoch, coalesceMetadata, metadataCacheKey } from "@/lib/cache";
import { getDatabaseIdentity } from "@/lib/database-identity";
import { createProcessSingleton } from "@/lib/process-singleton";
import { createReadOnlyArrJsonClient } from "@/lib/read-only-arr-client";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import type { RequestBudgetLike } from "@/types/budget";
import { describeError, logger } from "@/lib/logger";
import {
  fetchArrTagMap,
  fetchSonarrCutoffUnmetMap,
  type ArrCutoffFileInfo,
} from "./arr-tags-cutoff";
import {
  mergeSonarrShow,
  parseSonarrSeries,
  parseSonarrEpisodes,
  SonarrUnavailableError,
  type SonarrSeriesMetadata,
  type SonarrShow,
} from "@/metadata/sonarr-metadata";

export { mergeSonarrShow, SonarrUnavailableError, type SonarrShow };

// Fixed provider freshness is independent of the general TVDB/TMDB TTL setting.
const metadata = createProcessSingleton(
  "inventory.sonarrMetadata",
  () => new LRUCache<string, { value: unknown; expiresAt: number }>({ max: 256 })
);
const METADATA_TTL_MS = 600_000;
const DEFAULT_SONARR_INVENTORY_MAX_BYTES = 16 * 1024 * 1024;

interface CachedSonarrInventory {
  list: readonly SonarrSeriesMetadata[];
  byTvdbId: ReadonlyMap<number, SonarrSeriesMetadata>;
}

/** Capture settings and credentials once; a disabled integration does no HTTP or secret I/O. */
export async function openSonarrSession(): Promise<SonarrSession | null> {
  const epoch = cacheContextEpoch();
  if ((await getSetting("integration.sonarr.enabled")) !== "true") return null;
  try {
    const [baseUrl, rawInventoryMaxMiB, credential] = await Promise.all([
      getSetting("integration.sonarr.url"),
      getSetting("integration.sonarr.inventoryMaxMiB"),
      externalCredential("PINGUFUNK_SONARR_API_KEY"),
    ]);
    const limitMiB = configuredSetting("integration.sonarr.inventoryMaxMiB", rawInventoryMaxMiB);
    const inventoryMaxBytes = Number(limitMiB) * 1024 * 1024;
    if (!baseUrl || !credential.configured || !credential.value) throw new SonarrUnavailableError();
    if (epoch !== cacheContextEpoch()) throw new SonarrUnavailableError();
    return new SonarrSession(baseUrl, credential.value, inventoryMaxBytes);
  } catch (error) {
    logger.warn("Sonarr", "Failed to open Sonarr session", {
      provider: "sonarr",
      ...describeError(error),
    });
    throw new SonarrUnavailableError();
  }
}

export class SonarrSession {
  private readonly epoch = cacheContextEpoch();
  private readonly client: ReturnType<typeof createReadOnlyArrJsonClient>;
  private readonly context: string;
  private readonly inventoryMaxBytes: number;
  readonly deliveryIdentity: string;

  constructor(
    baseUrl: string,
    credential: string,
    inventoryMaxBytes = DEFAULT_SONARR_INVENTORY_MAX_BYTES
  ) {
    this.client = createReadOnlyArrJsonClient(baseUrl, credential);
    this.inventoryMaxBytes = inventoryMaxBytes;
    this.context = metadataCacheKey("sonarr-context", null, [
      baseUrl,
      credential,
      inventoryMaxBytes,
    ]);
    // Discovery survives process/cache epochs, but never an instance, credential
    // or database change. No connection detail is exposed or stored verbatim.
    this.deliveryIdentity = createHash("sha256")
      .update(JSON.stringify([getDatabaseIdentity(), baseUrl, credential]))
      .digest("hex");
  }

  get cacheIdentity(): string {
    return this.context;
  }

  private assertCurrent(budget: RequestBudgetLike): void {
    if (this.epoch !== cacheContextEpoch() || Date.now() >= budget.deadlineAt)
      throw new SonarrUnavailableError();
  }

  /**
   * Read-through LRU cache for immutable freshly-parsed Sonarr payloads.
   * Avoids double `structuredClone` thrashing on cold loads and large inventory reads;
   * callers treat returned snapshots as read-only (copying if they mutate arrays).
   */
  private async cached<T>(
    identity: unknown,
    budget: RequestBudgetLike,
    load: () => Promise<T>
  ): Promise<T> {
    this.assertCurrent(budget);
    const key = metadataCacheKey("sonarr", identity, this.context);
    const entry = metadata.get(key);
    if (entry && Date.now() < entry.expiresAt) return entry.value as T;
    try {
      const operation = coalesceMetadata(key, async () => {
        const loaded = await load();
        this.assertCurrent(budget);
        // Newly added series must not inherit a ten-minute definitive miss.
        if (loaded !== null) {
          metadata.set(key, {
            value: loaded,
            expiresAt: Date.now() + METADATA_TTL_MS,
          });
        }
        return loaded;
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      let value: T;
      try {
        value = await Promise.race([
          operation,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new SonarrUnavailableError()),
              Math.max(0, budget.deadlineAt - Date.now())
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      this.assertCurrent(budget);
      return value;
    } catch (error) {
      logger.warn("Sonarr", "Metadata request failed", {
        provider: "sonarr",
        ...describeError(error),
      });
      // Never cache an outage as a definitive empty library or reveal provider payloads.
      throw new SonarrUnavailableError();
    }
  }

  private async inventorySnapshot(
    budget: RequestBudgetLike,
    refresh = false
  ): Promise<CachedSonarrInventory> {
    if (refresh) metadata.delete(metadataCacheKey("sonarr", "inventory", this.context));
    return this.cached("inventory", budget, async () => {
      const list = parseSonarrSeries(
        await this.client(
          "api/v3/series",
          undefined,
          { requestBudget: budget },
          this.inventoryMaxBytes
        )
      );
      return {
        list,
        byTvdbId: new Map(list.map((series) => [series.tvdbId, series])),
      };
    });
  }

  async inventory(budget: RequestBudgetLike, refresh = false): Promise<SonarrSeriesMetadata[]> {
    const snapshot = await this.inventorySnapshot(budget, refresh);
    return [...snapshot.list];
  }

  /** Fetch Sonarr tag id -> label map (fail-soft). */
  async tags(budget: RequestBudgetLike): Promise<Map<number, string>> {
    this.assertCurrent(budget);
    return fetchArrTagMap(this.client, "sonarr", budget);
  }

  /** Fetch paginated Sonarr cutoff-unmet episodes map keyed by sonarrEpisodeId (fail-soft). */
  async cutoffUnmet(budget: RequestBudgetLike): Promise<Map<number, ArrCutoffFileInfo>> {
    this.assertCurrent(budget);
    return fetchSonarrCutoffUnmetMap(this.client, budget);
  }

  async show(
    tvdbId: number,
    budget: RequestBudgetLike = new HttpRequestBudget(),
    refresh = false
  ): Promise<SonarrShow | null> {
    if (!Number.isSafeInteger(tvdbId) || tvdbId < 1 || tvdbId > 2_147_483_647)
      throw new SonarrUnavailableError();
    if (refresh) {
      metadata.delete(metadataCacheKey("sonarr", ["show", tvdbId], this.context));
      await this.inventorySnapshot(budget, true);
    }
    return this.cached(["show", tvdbId], budget, async () => {
      const series = parseSonarrSeries(
        await this.client("api/v3/series", new URLSearchParams({ tvdbId: String(tvdbId) }), {
          requestBudget: budget,
        })
      );
      if (series.length === 0) return null;
      if (series.length !== 1 || series[0].tvdbId !== tvdbId) throw new SonarrUnavailableError();
      return this.episodes(series[0], budget, refresh);
    });
  }

  async episodes(
    series: SonarrSeriesMetadata,
    budget: RequestBudgetLike,
    refresh = false
  ): Promise<SonarrShow> {
    // O(1) lookup against the cached instance inventory (zero full-library cloning per series).
    let snapshot = await this.inventorySnapshot(budget);
    let verified = snapshot.byTvdbId.get(series.tvdbId);
    // A fresh filtered lookup can see an addition before the ten-minute RSS
    // inventory. Refresh one missing identity, sharing the caller's budget.
    if (!verified) {
      snapshot = await this.inventorySnapshot(budget, true);
      verified = snapshot.byTvdbId.get(series.tvdbId);
    }
    if (!verified || verified.sonarrId !== series.sonarrId) throw new SonarrUnavailableError();
    if (refresh) {
      metadata.delete(
        metadataCacheKey("sonarr", ["episodes", verified.sonarrId, verified.tvdbId], this.context)
      );
    }
    return this.cached(["episodes", verified.sonarrId, verified.tvdbId], budget, async () => ({
      // Only instance inventory may supply title/aliases, not caller fields.
      series: verified,
      episodes: parseSonarrEpisodes(
        await this.client(
          "api/v3/episode",
          new URLSearchParams({ seriesId: String(verified.sonarrId) }),
          { requestBudget: budget }
        ),
        verified.sonarrId
      ),
    }));
  }
}
