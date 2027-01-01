import { LRUCache } from "lru-cache";
import { createHash } from "node:crypto";
import { getSetting } from "@/lib/settings";
import { externalCredential } from "@/lib/credential-settings";
import { configuredSetting } from "@/lib/settings-schema";
import { cacheContextEpoch, coalesceMetadata, metadataCacheKey } from "@/lib/cache";
import { getDatabaseIdentity } from "@/lib/database-identity";
import { createProcessSingleton } from "@/lib/process-singleton";
import { createReadOnlyArrJsonClient } from "@/lib/read-only-arr-client";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import type { RequestBudgetLike } from "@/types/budget";
import { describeError, logger } from "@/lib/logger";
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

/** Capture settings and credentials once; a disabled integration does no HTTP or secret I/O. */
export async function openSonarrSession(): Promise<SonarrSession | null> {
  const epoch = cacheContextEpoch();
  if ((await getSetting("integration.sonarr.enabled")) !== "true") return null;
  try {
    const baseUrl = await getSetting("integration.sonarr.url");
    const limit = configuredSetting(
      "integration.sonarr.inventoryMaxMiB",
      await getSetting("integration.sonarr.inventoryMaxMiB")
    );
    const inventoryMaxBytes = Number(limit) * 1024 * 1024;
    const credential = await externalCredential("PINGUFUNK_SONARR_API_KEY");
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

  constructor(baseUrl: string, credential: string, inventoryMaxBytes = 20 * 1024 * 1024) {
    this.client = createReadOnlyArrJsonClient(baseUrl, credential);
    this.inventoryMaxBytes = inventoryMaxBytes;
    this.context = metadataCacheKey("sonarr-context", inventoryMaxBytes, [baseUrl, credential]);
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

  private async cached<T>(
    identity: unknown,
    budget: RequestBudgetLike,
    load: () => Promise<T>
  ): Promise<T> {
    this.assertCurrent(budget);
    const key = metadataCacheKey("sonarr", identity, this.context);
    const entry = metadata.get(key);
    if (entry && Date.now() < entry.expiresAt) return structuredClone(entry.value) as T;
    try {
      const operation = coalesceMetadata(key, async () => {
        const loaded = await load();
        this.assertCurrent(budget);
        // Newly added series must not inherit a ten-minute definitive miss.
        if (loaded !== null)
          metadata.set(key, {
            value: structuredClone(loaded),
            expiresAt: Date.now() + METADATA_TTL_MS,
          });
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
      return structuredClone(value);
    } catch (error) {
      logger.warn("Sonarr", "Metadata request failed", {
        provider: "sonarr",
        ...describeError(error),
      });
      // Never cache an outage as a definitive empty library or reveal provider payloads.
      throw new SonarrUnavailableError();
    }
  }

  async inventory(budget: RequestBudgetLike, refresh = false): Promise<SonarrSeriesMetadata[]> {
    if (refresh) metadata.delete(metadataCacheKey("sonarr", "inventory", this.context));
    return this.cached("inventory", budget, async () =>
      parseSonarrSeries(
        await this.client(
          "api/v3/series",
          undefined,
          { requestBudget: budget },
          this.inventoryMaxBytes
        )
      )
    );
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
      await this.inventory(budget, true);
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
    // Only accept a series verified by this instance, not a caller-supplied local ID.
    let inventory = await this.inventory(budget);
    let verified = inventory.find((item) => item.tvdbId === series.tvdbId);
    // A fresh filtered lookup can see an addition before the ten-minute RSS
    // inventory. Refresh one missing identity, sharing the caller's budget.
    if (!verified) {
      inventory = await this.inventory(budget, true);
      verified = inventory.find((item) => item.tvdbId === series.tvdbId);
    }
    if (!verified || verified.sonarrId !== series.sonarrId) throw new SonarrUnavailableError();
    if (refresh)
      metadata.delete(
        metadataCacheKey("sonarr", ["episodes", verified.sonarrId, verified.tvdbId], this.context)
      );
    return this.cached(["episodes", verified.sonarrId, verified.tvdbId], budget, async () => ({
      // Only instance inventory may supply title/aliases, not caller fields.
      series: verified,
      episodes: parseSonarrEpisodes(
        await this.client(
          "api/v3/episode",
          new URLSearchParams({ seriesId: String(verified.sonarrId) }),
          { requestBudget: budget },
          this.inventoryMaxBytes
        ),
        verified.sonarrId
      ),
    }));
  }
}
