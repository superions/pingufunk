import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { NextRequest } from "next/server";
import { CREDENTIAL_ENV } from "../../src/lib/settings-redaction";
import { deleteProcessSingleton } from "../../src/lib/process-singleton";
import {
  YOUTUBE_INDEX_KEY,
  YOUTUBE_REGISTRY_KEY,
  YOUTUBE_ENABLED_KEY,
  confirmedYoutubeSave,
  type YoutubeSave,
  type YoutubeSnapshot,
} from "../../src/lib/youtube-catalogue";
import type { CatalogueStore } from "../../src/catalogue/types";
import type { ApiResultItem } from "../../src/types";
import { selectedTestBackends } from "./backend-selection";

const backends = selectedTestBackends();
const pgUrl = process.env.PINGUFUNK_TEST_DATABASE_URL;
if (backends.includes("postgresql")) {
  if (process.env.PINGUFUNK_REQUIRE_PG_TESTS !== "1") {
    throw Error("PostgreSQL integration project requires PINGUFUNK_REQUIRE_PG_TESTS=1");
  }
  const target = new URL(pgUrl ?? "");
  if (
    !["postgres:", "postgresql:"].includes(target.protocol) ||
    !["127.0.0.1", "localhost"].includes(target.hostname) ||
    target.pathname !== "/pingufunk_qa"
  )
    throw Error("Disposable loopback PostgreSQL required");
}
let directory: string | undefined;
let disconnect: (() => Promise<void>) | undefined;
let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  await stop?.();
  await disconnect?.();
  stop = undefined;
  disconnect = undefined;
  vi.doUnmock("@/sources/youtube/resolve");
  delete (globalThis as { prisma?: unknown }).prisma;
  deleteProcessSingleton("youtube.catalogueRuntime");
  delete (globalThis as Record<symbol, unknown>)[
    Symbol.for("pingufunk.demand-enrichment-handler.v1")
  ];
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

for (const provider of backends)
  it(`preserves generation-bound configuration, paged index, child ownership and zero jobs on real ${provider}`, async () => {
    directory = mkdtempSync(path.join(tmpdir(), "pingufunk-p172-catalogue-"));
    let url = `file:${path.join(directory, "database.sqlite")}`;
    if (provider === "postgresql") {
      const target = new URL(pgUrl!);
      target.searchParams.set("schema", "p17_catalogue");
      url = target.href;
    }
    vi.stubEnv("DATABASE_URL", url);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    for (const key of Object.values(CREDENTIAL_ENV)) {
      vi.stubEnv(key, undefined);
      vi.stubEnv(`${key}_FILE`, undefined);
    }
    const migrated = spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
      env: process.env,
      encoding: "utf8",
      timeout: 30000,
    });
    expect(migrated.status).toBe(0);
    vi.resetModules();
    let { prisma } = await import("../../src/lib/db");
    disconnect = () => prisma.$disconnect();
    await prisma.config.deleteMany();
    await prisma.download.deleteMany();
    const fixture = path.join(directory, "metadata.json");
    const calls = path.join(directory, "calls.jsonl");
    const pids = path.join(directory, "pids.json");
    const executable = path.join(directory, "synthetic-ytdlp");
    const channel = "UCaaaaaaaaaaaaaaaaaaaaaa";
    writeFileSync(
      executable,
      `#!${process.execPath}
const fs=require('node:fs');const {spawn}=require('node:child_process');
const args=process.argv.slice(2);if(!args.includes('--simulate')||!args.includes('--skip-download')||!args.includes('--ignore-config'))process.exit(9);
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');
const config=JSON.parse(fs.readFileSync(${JSON.stringify(fixture)},'utf8'));
// Existence is the parent barrier: publish complete PID state atomically.
if(config.mode==='wait'){const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(${JSON.stringify(pids + ".tmp")},JSON.stringify({pid:process.pid,child:child.pid}));fs.renameSync(${JSON.stringify(pids + ".tmp")},${JSON.stringify(pids)});setInterval(()=>{},1000);}
else {
const url=new URL(args.at(-1));const id=url.searchParams.get('list')||url.searchParams.get('v')||url.pathname.split('/').at(-1);
const offset=Number(args[args.indexOf('--playlist-start')+1])-1;
if(config.mode==='followup'&&offset>0)process.exit(1);
if(config.mode==='invalid'){process.stdout.write('{}');process.exit(0);}
const count=config.mode==='limited'||config.mode==='capacity'?1000:101;
const entries=Array.from({length:Math.min(100,Math.max(0,count-offset))},(_,i)=>({id:String(offset+i+(config.mode==='overlap'?1000:0)).padStart(11,'0'),title:'Synthetic episode '+(offset+i),channel_id:config.mode==='foreign'?'UCbbbbbbbbbbbbbbbbbbbbbb':${JSON.stringify(channel)},duration:120,description:config.mode==='pagecapacity'?'ü'.repeat(8000):config.mode==='capacity'?'x'.repeat(8000):'Synthetic metadata',upload_date:'20260228'}));
if(config.mode==='missing')delete entries[0].id;
if(config.mode==='unavailable'&&offset===0)entries[0]={id:'00000000000',availability:'private',title:'[Private video]'};
if(config.mode==='success'&&offset===100)entries.push({availability:'private',id:null,title:'[Private video]'});
process.stdout.write(JSON.stringify({id,channel_id:${JSON.stringify(channel)},channel:'Synthetic channel',title:'Synthetic programme',entries}));
}
`,
      { mode: 0o755 }
    );
    const mode = (value: string) => writeFileSync(fixture, JSON.stringify({ mode: value }));
    mode("success");
    await prisma.config.createMany({
      data: [
        { key: "download.ytdlpPath", value: executable },
        { key: "legacy.retained", value: "unchanged" },
      ],
    });
    const fetch = vi.fn(async () => {
      throw Error("No network in metadata fixture");
    });
    vi.stubGlobal("fetch", fetch);
    let api = await import("../../src/app/api/youtube/catalogue/route");
    let service = await import("@/orchestration/youtube/registry-refresh");
    stop = () => service.stopYoutubeCatalogueRefresh();
    const post = (
      body: unknown,
      headers: Record<string, string> = { "X-Pingufunk-Catalogue": "1" }
    ) =>
      api.POST(
        new NextRequest("http://localhost/api/youtube/catalogue", {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        })
      );
    const snapshot = async () => {
      const response = await api.GET(new NextRequest("http://localhost/api/youtube/catalogue"));
      expect(response.status).toBe(200);
      return response.json() as Promise<YoutubeSnapshot>;
    };
    const page = async (n: number) => {
      const response = await api.GET(
        new NextRequest(`http://localhost/api/youtube/catalogue?page=${n}`)
      );
      expect(response.status).toBe(200);
      return response.json();
    };
    const waitFor = async (predicate: () => Promise<boolean>) => {
      for (let i = 0; i < 250; i++) {
        if (await predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw Error("Owned fixture did not settle");
    };
    const settled = () => waitFor(async () => !(await snapshot()).scan.state.includes("running"));
    const initial = await snapshot();
    expect(initial.enabled).toBe(false);
    expect(initial.registry.channels).toHaveLength(5);
    expect(await prisma.config.count()).toBe(2);
    expect(existsSync(calls)).toBe(false);
    expect((await post({ action: "inspect", url: "https://evil.invalid/path" })).status).toBe(400);
    expect((await post({ action: "inspect", url: channel }, {})).status).toBe(403);
    expect(
      (
        await post(
          { action: "inspect", url: channel },
          { "X-Pingufunk-Catalogue": "1", origin: "https://evil.invalid" }
        )
      ).status
    ).toBe(403);
    const checked = await post({ action: "inspect", url: channel });
    expect(checked.status).toBe(200);
    expect((await checked.json()).channelId).toBe(channel);
    const callCount = () =>
      existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").length : 0;
    const beforeSave = callCount();
    expect(
      (
        await api.POST(
          new NextRequest("http://localhost/api/youtube/catalogue", {
            method: "POST",
            headers: { "X-Pingufunk-Catalogue": "1" },
            body: " ".repeat(1024 * 1024) + '{"action":"cancel"}',
          })
        )
      ).status
    ).toBe(400);
    const submitted: YoutubeSave = {
      action: "save",
      revision: initial.revision,
      enabled: true,
      registry: structuredClone(initial.registry),
    };
    submitted.registry.channels.push({ id: channel, name: "Synthetic channel", enabled: true });
    submitted.registry.programMappings.push({
      kind: "series",
      channelId: channel,
      sourceId: "PLabcdefghijklm",
      name: "Synthetic programme",
      targetId: 42,
      enabled: true,
    });
    const saved = await post(submitted);
    expect(saved.status).toBe(200);
    let current = confirmedYoutubeSave(await saved.json(), submitted);
    expect(callCount()).toBe(beforeSave);
    expect(await prisma.download.count()).toBe(0);
    expect((await post(submitted)).status).toBe(409);
    expect((await snapshot()).revision).toBe(current.revision);
    // Second native statement fails: neither registry nor switch may partially commit.
    const fault =
      provider === "sqlite"
        ? `CREATE TRIGGER p17_reject_enable BEFORE UPDATE ON Config WHEN NEW.key='provider.youtube.enabled' BEGIN SELECT RAISE(ABORT,'synthetic'); END`
        : `ALTER TABLE "Config" ADD CONSTRAINT p17_reject_enable CHECK (key <> 'provider.youtube.enabled' OR value <> 'false') NOT VALID`;
    await prisma.$executeRawUnsafe(fault);
    try {
      const failed = await post({ ...submitted, revision: current.revision, enabled: false });
      expect(failed.status).toBe(500);
      expect((await failed.json()).committed).toBe("unknown");
      expect((await snapshot()).revision).toBe(current.revision);
    } finally {
      await prisma.$executeRawUnsafe(
        provider === "sqlite"
          ? "DROP TRIGGER p17_reject_enable"
          : `ALTER TABLE "Config" DROP CONSTRAINT p17_reject_enable`
      );
    }
    // Two same-generation writers must never both confirm a replacement.
    const concurrent = await Promise.all([
      post({ ...submitted, revision: current.revision }),
      post({ ...submitted, revision: current.revision }),
    ]);
    expect(concurrent.map((response) => response.status).sort()).toEqual([200, 409]);
    current = await snapshot();
    const transaction = prisma.$transaction.bind(prisma);
    const lost = vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (
      ...args: unknown[]
    ) => {
      await (transaction as (...args: unknown[]) => Promise<unknown>)(...args);
      throw Error("Synthetic lost acknowledgement");
    }) as typeof prisma.$transaction);
    try {
      const unknown = await post({ ...submitted, revision: current.revision });
      expect(unknown.status).toBe(500);
      expect((await unknown.json()).committed).toBe("unknown");
    } finally {
      lost.mockRestore();
    }
    const resolved = await snapshot();
    expect(resolved.revision).not.toBe(current.revision);
    expect(resolved.registry).toEqual(submitted.registry);
    current = resolved;
    expect((await post({ action: "refresh", revision: current.revision })).status).toBe(202);
    await settled();
    current = await snapshot();
    expect(current.scan.state).toBe("complete");
    expect(current.scan.batches).toBe(2);
    expect(current.scan.entries).toBe(102);
    let first = await page(0);
    const second = await page(1);
    expect(first.items).toHaveLength(100);
    expect(second.items).toHaveLength(2);
    expect(first.count).toBe(102);
    expect(first.items[0].content).toMatchObject({
      duration: 120,
      size: 0,
      url_video: "",
      url_video_hd: "",
      url_video_low: "",
      contentDates: { providerDay: "2026-02-28" },
    });
    expect(second.items[1]).toMatchObject({
      videoId: null,
      channelId: null,
      availability: "unavailable",
      content: null,
    });
    expect((await post({ action: "refresh", revision: current.revision })).status).toBe(409);
    let oldPages = await prisma.config.findMany({
      where: { key: { startsWith: `${YOUTUBE_INDEX_KEY}.page.` } },
      orderBy: { key: "asc" },
    });
    const age = async () => {
      const row = await prisma.config.findUniqueOrThrow({ where: { key: YOUTUBE_INDEX_KEY } });
      const manifest = JSON.parse(row.value);
      manifest.attemptedAt = Date.now() - 6 * 60 * 60 * 1000 - 1;
      await prisma.config.update({
        where: { key: YOUTUBE_INDEX_KEY },
        data: { value: JSON.stringify(manifest) },
      });
    };
    const firstSeen = first.items[0].content.filmlisteTimestamp;
    const future = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60 * 60 * 1000 + 2000);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let publishing = false;
    let transactions = 0;
    const delayed = vi.spyOn(prisma, "$transaction").mockImplementation((async (
      ...args: unknown[]
    ) => {
      if (++transactions === 2) {
        publishing = true;
        await held;
      }
      return (transaction as (...args: unknown[]) => Promise<unknown>)(...args);
    }) as typeof prisma.$transaction);
    try {
      expect((await post({ action: "refresh", revision: current.revision })).status).toBe(202);
      await waitFor(async () => publishing);
      expect((await snapshot()).scan.state).toBe("running");
      release();
      await settled();
    } finally {
      release();
      delayed.mockRestore();
      future.mockRestore();
    }
    first = await page(0);
    expect(first.items[0].content.filmlisteTimestamp).toBe(firstSeen);
    expect(first.items[0].content.contentDates.catalogueUpdatedAt).toBeGreaterThan(firstSeen);
    oldPages = await prisma.config.findMany({
      where: { key: { startsWith: `${YOUTUBE_INDEX_KEY}.page.` } },
      orderBy: { key: "asc" },
    });
    const rejectPage =
      provider === "sqlite"
        ? `CREATE TRIGGER p17_reject_page BEFORE INSERT ON Config WHEN NEW.key LIKE 'internal.youtube.catalogue.v1.page.%' BEGIN SELECT RAISE(ABORT,'synthetic'); END`
        : `ALTER TABLE "Config" ADD CONSTRAINT p17_reject_page CHECK (key NOT LIKE 'internal.youtube.catalogue.v1.page.%') NOT VALID`;
    await prisma.$executeRawUnsafe(rejectPage);
    try {
      await age();
      expect((await post({ action: "refresh", revision: current.revision })).status).toBe(202);
      await settled();
      expect((await snapshot()).scan.state).toBe("failed");
      expect(
        await prisma.config.findMany({
          where: { key: { startsWith: `${YOUTUBE_INDEX_KEY}.page.` } },
          orderBy: { key: "asc" },
        })
      ).toEqual(oldPages);
    } finally {
      await prisma.$executeRawUnsafe(
        provider === "sqlite"
          ? "DROP TRIGGER p17_reject_page"
          : `ALTER TABLE "Config" DROP CONSTRAINT p17_reject_page`
      );
    }
    for (const failure of [
      "followup",
      "foreign",
      "missing",
      "invalid",
      "limited",
      "capacity",
      "pagecapacity",
    ]) {
      await age();
      mode(failure);
      const count = callCount();
      expect((await post({ action: "refresh", revision: current.revision })).status).toBe(202);
      if (failure === "pagecapacity") {
        const read = prisma.config.findUnique.bind(prisma.config);
        let captured = false;
        let release = () => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const delayedRead = vi.spyOn(prisma.config, "findUnique").mockImplementation((async (
          ...args: unknown[]
        ) => {
          const row = await (read as (...args: unknown[]) => Promise<{ value: string } | null>)(
            ...args
          );
          const request = args[0] as { where?: { key?: string } };
          if (
            !captured &&
            request.where?.key === YOUTUBE_INDEX_KEY &&
            row &&
            JSON.parse(row.value).scan.state === "running"
          ) {
            captured = true;
            await held;
          }
          return row;
        }) as typeof prisma.config.findUnique);
        const pending = snapshot();
        try {
          await waitFor(async () => captured);
          await waitFor(async () => {
            const row = await read({ where: { key: YOUTUBE_INDEX_KEY } });
            return !!row && JSON.parse(row.value).scan.state === "limited";
          });
          await service.cancelYoutubeCatalogue();
          release();
          expect((await pending).scan.state).toBe("limited");
        } finally {
          release();
          await pending;
          delayedRead.mockRestore();
        }
        const previous = await read({ where: { key: YOUTUBE_INDEX_KEY } });
        const foreignAttempt = JSON.parse(previous!.value);
        foreignAttempt.token = "00000000-0000-4000-8000-000000000001";
        foreignAttempt.scan.state = "running";
        await prisma.config.update({
          where: { key: YOUTUBE_INDEX_KEY },
          data: { value: JSON.stringify(foreignAttempt) },
        });
        expect((await snapshot()).scan.state).toBe("interrupted");
        await prisma.config.update({
          where: { key: YOUTUBE_INDEX_KEY },
          data: { value: previous!.value },
        });
      }
      await settled();
      const result = await snapshot();
      expect(result.scan.state).toBe(
        ["limited", "capacity", "pagecapacity"].includes(failure) ? "limited" : "failed"
      );
      if (failure === "capacity") expect(result.scan.message).toContain("8 MiB");
      if (failure === "pagecapacity") expect(result.scan.message).toContain("1 MiB");
      expect(
        await prisma.config.findMany({
          where: { key: { startsWith: `${YOUTUBE_INDEX_KEY}.page.` } },
          orderBy: { key: "asc" },
        })
      ).toEqual(oldPages);
      expect(callCount() - count).toBeLessThanOrEqual(10);
      expect((await page(0)).items).toEqual(first.items);
    }
    // A known video keeps its original RSS age through an unavailable scan.
    for (const state of ["unavailable", "success"]) {
      mode(state);
      await age();
      expect((await post({ action: "refresh", revision: current.revision })).status).toBe(202);
      await settled();
      expect((await snapshot()).scan.state).toBe("complete");
      const row = (await page(0)).items[0];
      expect(row.firstSeenAt).toBe(firstSeen);
      if (state === "unavailable") expect(row.content).toBeNull();
      else expect(row.content.filmlisteTimestamp).toBe(firstSeen);
    }
    // A lost publish acknowledgement must not hide a committed complete manifest
    // while the conditional failure-status write is still pending.
    await age();
    let recovering = false;
    let releaseRecovery = () => {};
    const recoveryHeld = new Promise<void>((resolve) => {
      releaseRecovery = resolve;
    });
    const update = prisma.config.updateMany.bind(prisma.config);
    const holdRecovery = vi.spyOn(prisma.config, "updateMany").mockImplementation((async (
      ...args: unknown[]
    ) => {
      const request = args[0] as { where: { key: string }; data: { value: string } };
      if (
        request.where.key === YOUTUBE_INDEX_KEY &&
        JSON.parse(request.data.value).scan.state === "failed"
      ) {
        recovering = true;
        await recoveryHeld;
      }
      return (update as (...args: unknown[]) => Promise<unknown>)(...args);
    }) as typeof prisma.config.updateMany);
    let publicationTransactions = 0;
    const losePublishAck = vi.spyOn(prisma, "$transaction").mockImplementation((async (
      ...args: unknown[]
    ) => {
      const result = await (transaction as (...args: unknown[]) => Promise<unknown>)(...args);
      if (++publicationTransactions === 2)
        throw Error("Synthetic lost publication acknowledgement");
      return result;
    }) as typeof prisma.$transaction);
    try {
      expect((await post({ action: "refresh", revision: current.revision })).status).toBe(202);
      await waitFor(async () => recovering);
      expect((await snapshot()).scan.state).toBe("complete");
    } finally {
      releaseRecovery();
      await service.cancelYoutubeCatalogue();
      holdRecovery.mockRestore();
      losePublishAck.mockRestore();
    }
    first = await page(0);
    oldPages = await prisma.config.findMany({
      where: { key: { startsWith: `${YOUTUBE_INDEX_KEY}.page.` } },
      orderBy: { key: "asc" },
    });
    // Abort after the real final insert, while the publishing transaction can roll back.
    await age();
    let inserted = false;
    let releaseInsert = () => {};
    const insertHeld = new Promise<void>((resolve) => {
      releaseInsert = resolve;
    });
    const abortPublication = vi.spyOn(prisma, "$transaction").mockImplementation((async (
      ...args: unknown[]
    ) => {
      const callback = args[0] as (tx: { config: typeof prisma.config }) => Promise<unknown>;
      return transaction(
        async (tx) => {
          const create = tx.config.create.bind(tx.config);
          const config = new Proxy(tx.config, {
            get(target, key) {
              if (key === "create")
                return async (...parameters: Parameters<typeof create>) => {
                  const row = await create(...parameters);
                  if (parameters[0].data.key.endsWith(".1")) {
                    inserted = true;
                    await insertHeld;
                  }
                  return row;
                };
              return Reflect.get(target, key);
            },
          });
          return callback({ config });
        },
        args[1] as { timeout?: number }
      );
    }) as typeof prisma.$transaction);
    try {
      await service.refreshYoutubeCatalogue(current.revision);
      await waitFor(async () => inserted);
      const cancelling = service.cancelYoutubeCatalogue();
      releaseInsert();
      await cancelling;
      expect((await snapshot()).scan.state).toBe("cancelled");
      expect(
        await prisma.config.findMany({
          where: { key: { startsWith: `${YOUTUBE_INDEX_KEY}.page.` } },
          orderBy: { key: "asc" },
        })
      ).toEqual(oldPages);
    } finally {
      releaseInsert();
      await service.cancelYoutubeCatalogue();
      abortPublication.mockRestore();
    }
    // A committed replacement between manifest and page reads permits exactly one reread.
    const originalRead = prisma.config.findUnique.bind(prisma.config);
    const oldManifest = await prisma.config.findUniqueOrThrow({
      where: { key: YOUTUBE_INDEX_KEY },
    });
    const replacement = JSON.parse(oldManifest.value);
    const previousKey = replacement.pages[0];
    const replacementKey = previousKey + "0";
    let replaced = false;
    const replaceOnRead = vi.spyOn(prisma.config, "findUnique").mockImplementation((async (
      ...args: unknown[]
    ) => {
      if ((args[0] as { where: { key: string } }).where.key === previousKey && !replaced) {
        replaced = true;
        replacement.pages[0] = replacementKey;
        await prisma.$transaction(async (tx) => {
          await tx.config.update({ where: { key: previousKey }, data: { key: replacementKey } });
          await tx.config.update({
            where: { key: YOUTUBE_INDEX_KEY },
            data: { value: JSON.stringify(replacement) },
          });
        });
      }
      return (originalRead as (...args: unknown[]) => Promise<unknown>)(...args);
    }) as typeof prisma.config.findUnique);
    try {
      expect((await page(0)).items).toEqual(first.items);
      expect(replaced).toBe(true);
    } finally {
      replaceOnRead.mockRestore();
    }
    await prisma.config.delete({ where: { key: replacementKey } });
    expect(
      (await api.GET(new NextRequest("http://localhost/api/youtube/catalogue?page=0"))).status
    ).toBe(503);
    // Losing the manifest is corruption, not a successfully published empty generation.
    const missingManifest = vi.spyOn(prisma.config, "findUnique").mockImplementation((async (
      ...args: unknown[]
    ) => {
      if ((args[0] as { where: { key: string } }).where.key === replacementKey)
        await prisma.config.delete({ where: { key: YOUTUBE_INDEX_KEY } });
      return (originalRead as (...args: unknown[]) => Promise<unknown>)(...args);
    }) as typeof prisma.config.findUnique);
    try {
      expect(
        (await api.GET(new NextRequest("http://localhost/api/youtube/catalogue?page=0"))).status
      ).toBe(503);
    } finally {
      missingManifest.mockRestore();
      await prisma.config.create({
        data: { key: YOUTUBE_INDEX_KEY, value: JSON.stringify(replacement) },
      });
    }
    await prisma.config.create({
      data: { key: replacementKey, value: JSON.stringify(first.items) },
    });
    await age();
    mode("wait");
    expect((await post({ action: "refresh", revision: current.revision })).status).toBe(202);
    await waitFor(async () => existsSync(pids));
    const children = JSON.parse(readFileSync(pids, "utf8"));
    expect((await post({ action: "refresh", revision: current.revision })).status).toBe(409);
    const disabled = await post({ ...submitted, revision: current.revision, enabled: false });
    expect(disabled.status).toBe(200);
    await service.cancelYoutubeCatalogue();
    await waitFor(async () => {
      try {
        process.kill(children.pid, 0);
        return false;
      } catch {
        return true;
      }
    });
    await waitFor(async () => {
      try {
        process.kill(children.child, 0);
        return false;
      } catch {
        return true;
      }
    });
    expect((await snapshot()).enabled).toBe(false);
    expect((await page(0)).current).toBe(false);
    expect(await prisma.download.count()).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(
      await prisma.config.findUniqueOrThrow({ where: { key: "legacy.retained" } })
    ).toMatchObject({ value: "unchanged" });
    const settings = await import("../../src/app/api/settings/route");
    expect(
      await (await settings.GET(new NextRequest("http://localhost/api/settings"))).json()
    ).not.toHaveProperty(YOUTUBE_INDEX_KEY);
    expect(
      (
        await settings.GET(
          new NextRequest(`http://localhost/api/settings?key=${YOUTUBE_REGISTRY_KEY}`)
        )
      ).status
    ).toBe(404);
    expect(
      (
        await settings.POST(
          new NextRequest("http://localhost/api/settings", {
            method: "POST",
            body: JSON.stringify({ key: YOUTUBE_ENABLED_KEY, value: "true" }),
          })
        )
      ).status
    ).toBe(400);
    await service.stopYoutubeCatalogueRefresh();
    await prisma.$disconnect();
    delete (globalThis as { prisma?: unknown }).prisma;
    deleteProcessSingleton("youtube.catalogueRuntime");
    vi.resetModules();
    ({ prisma } = await import("../../src/lib/db"));
    disconnect = () => prisma.$disconnect();
    api = await import("../../src/app/api/youtube/catalogue/route");
    service = await import("@/orchestration/youtube/registry-refresh");
    stop = () => service.stopYoutubeCatalogueRefresh();
    expect((await snapshot()).enabled).toBe(false);
    expect((await page(0)).items).toEqual(first.items);
    // One video may appear in two programme playlists; its first observation is global.
    const overlapping = structuredClone(submitted);
    overlapping.revision = (await snapshot()).revision;
    overlapping.registry.programMappings.push({
      ...overlapping.registry.programMappings.at(-1)!,
      sourceId: "PLoverlapping123",
    });
    expect((await post(overlapping)).status).toBe(200);
    mode("overlap");
    await age();
    const baseTime = Date.now();
    const baseCalls = callCount();
    const advancing = vi
      .spyOn(Date, "now")
      .mockImplementation(() => baseTime + (callCount() - baseCalls) * 2000);
    try {
      const revision = (await snapshot()).revision;
      expect((await post({ action: "refresh", revision })).status).toBe(202);
      await settled();
      expect((await snapshot()).scan.state).toBe("complete");
      const entries = [
        ...(await page(0)).items,
        ...(await page(1)).items,
        ...(await page(2)).items,
      ];
      const copies = entries.filter((row) => row.videoId === "00000001000");
      expect(copies).toHaveLength(2);
      const earliest = copies[0].content.filmlisteTimestamp;
      expect(copies[1].content.filmlisteTimestamp).toBe(earliest);
      await age();
      expect((await post({ action: "refresh", revision })).status).toBe(202);
      await settled();
      const refreshed = [
        ...(await page(0)).items,
        ...(await page(1)).items,
        ...(await page(2)).items,
      ];
      expect(
        refreshed
          .filter((row) => row.videoId === "00000001000")
          .map((row) => row.content.filmlisteTimestamp)
      ).toEqual([earliest, earliest]);
      expect(await prisma.download.count()).toBe(0);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      advancing.mockRestore();
    }
    // Shutdown while claim preparation is pending drains it and starts no child.
    await age();
    const revisionBeforeStop = (await snapshot()).revision;
    let preparing = false;
    let releasePrepare = () => {};
    const prepareHeld = new Promise<void>((resolve) => {
      releasePrepare = resolve;
    });
    const prepare = vi.spyOn(prisma, "$prepareMutation").mockImplementationOnce(async () => {
      preparing = true;
      await prepareHeld;
    });
    const beforeStopCalls = callCount();
    const pendingRefresh = post({ action: "refresh", revision: revisionBeforeStop });
    try {
      await waitFor(async () => preparing);
      let stopped = false;
      const stopping = service.stopYoutubeCatalogueRefresh().then(() => {
        stopped = true;
      });
      await Promise.resolve();
      expect(stopped).toBe(false);
      releasePrepare();
      await stopping;
      expect((await pendingRefresh).status).not.toBe(202);
      expect(callCount()).toBe(beforeStopCalls);
    } finally {
      releasePrepare();
      await pendingRefresh;
      prepare.mockRestore();
    }
    // Reads that began before stop must not claim after it returned.
    service.startYoutubeCatalogueRefresh();
    const readMany = prisma.config.findMany.bind(prisma.config);
    let reading = false;
    let releaseRead = () => {};
    const readHeld = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const holdRead = vi.spyOn(prisma.config, "findMany").mockImplementationOnce((async (
      ...args: unknown[]
    ) => {
      const rows = await (readMany as (...args: unknown[]) => Promise<unknown>)(...args);
      reading = true;
      await readHeld;
      return rows;
    }) as typeof prisma.config.findMany);
    const lateRefresh = post({ action: "refresh", revision: revisionBeforeStop });
    try {
      await waitFor(async () => reading);
      await service.stopYoutubeCatalogueRefresh();
      releaseRead();
      expect((await lateRefresh).status).toBe(409);
      expect(callCount()).toBe(beforeStopCalls);
    } finally {
      releaseRead();
      await lateRefresh;
      holdRead.mockRestore();
    }
    await prisma.config.update({
      where: { key: YOUTUBE_REGISTRY_KEY },
      data: { value: "invalid private registry" },
    });
    const { withSettingsSnapshot } = await import("../../src/lib/settings");
    expect(await withSettingsSnapshot(async () => "unrelated search remains independent")).toBe(
      "unrelated search remains independent"
    );
    expect((await api.GET(new NextRequest("http://localhost/api/youtube/catalogue"))).status).toBe(
      503
    );
    await prisma.config.deleteMany();
  }, 90000);

for (const provider of backends)
  it(`caps foreground YouTube search at 8 uncached videos, serves warm DB cache with 0 resolver calls, stays fail-closed, and warms wanted YouTube episodes on real ${provider} (O2.2)`, async () => {
    directory = mkdtempSync(path.join(tmpdir(), "pingufunk-o22-yt-search-"));
    let url = `file:${path.join(directory, "database.sqlite")}`;
    if (provider === "postgresql") {
      const target = new URL(pgUrl!);
      target.searchParams.set("schema", "p17_catalogue");
      url = target.href;
    }
    vi.stubEnv("DATABASE_URL", url);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    for (const key of Object.values(CREDENTIAL_ENV)) {
      vi.stubEnv(key, undefined);
      vi.stubEnv(`${key}_FILE`, undefined);
    }
    const migrated = spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
      env: process.env,
      encoding: "utf8",
      timeout: 30000,
    });
    expect(migrated.status).toBe(0);

    const channel = "UCbbbbbbbbbbbbbbbbbbbbbb";
    const playlist = "PLo22decoupled123";
    const tvdbId = 77220;
    const showName = "O22 Weltraum Doku";
    const episodeTitles = Array.from({ length: 25 }, (_, i) => `Sternenreise ${i + 1}`);
    const videoIds = Array.from(
      { length: 25 },
      (_, i) => `ytO22Ep${String(i + 1).padStart(4, "0")}`
    );

    const failingVideos = new Set<string>();
    const resolvedCalls: string[] = [];
    vi.doMock("@/sources/youtube/resolve", () => ({
      resolveYoutubeMedia: vi.fn(async (ref: { videoId: string; channelId: string }) => {
        resolvedCalls.push(ref.videoId);
        if (failingVideos.has(ref.videoId)) {
          throw new Error(`Simulated yt-dlp timeout for ${ref.videoId}`);
        }
        const selection = {
          videoFormat: "137",
          audioFormat: "140-de",
          audioTrack: "140-de",
          width: 1920,
          height: 1080,
          duration: 2700,
          language: "de",
        };
        return {
          videoId: ref.videoId,
          channelId: ref.channelId,
          selection,
          selections: [selection],
          originalVersion: false,
          subtitleTracks: [],
        };
      }),
    }));

    vi.resetModules();
    const { prisma } = await import("../../src/lib/db");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw Error("No live network allowed in O2.2 integration test");
      })
    );
    const registryRefresh = await import("@/orchestration/youtube/registry-refresh");
    const api = await import("../../src/app/api/youtube/catalogue/route");
    const { youtubeSearchAdapter } = await import("@/orchestration/youtube/search");
    const { validateYoutubeEnqueue } = await import("@/orchestration/youtube/bindings");
    const { clearDemandEnrichmentHandler, registerDemandEnrichmentHandler } =
      await import("@/lib/demand-enrichment-hook");
    const { clearEnrichmentMemoryState, urlIdentityHash } =
      await import("@/sources/enrichment-store");
    const { warmWantedInventoryEnrichment, stopEnrichmentWorker } =
      await import("@/server/enrichment-worker");
    const { clearSettingsCache } = await import("@/lib/settings");

    stop = async () => {
      clearDemandEnrichmentHandler();
      await stopEnrichmentWorker();
      await registryRefresh.stopYoutubeCatalogueRefresh();
    };
    disconnect = async () => {
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
      await prisma.sourceEnrichment.deleteMany();
      await prisma.arrEpisode.deleteMany();
      await prisma.arrSeries.deleteMany();
      await prisma.tvdbEpisode.deleteMany();
      await prisma.tvdbSeries.deleteMany();
      await prisma.config.deleteMany();
      await prisma.$disconnect();
    };

    await prisma.config.deleteMany();
    await prisma.sourceEnrichment.deleteMany();
    await prisma.arrEpisode.deleteMany();
    await prisma.arrSeries.deleteMany();
    await prisma.arrMovie.deleteMany();
    await prisma.tvdbEpisode.deleteMany();
    await prisma.tvdbSeries.deleteMany();

    const executable = path.join(directory, "synthetic-ytdlp-o22");
    writeFileSync(
      executable,
      `#!${process.execPath}
const entries = ${JSON.stringify(
        episodeTitles.map((name, i) => ({
          id: videoIds[i],
          title: `${showName}, Staffel 1, Folge ${i + 1}: ${name}`,
          channel_id: channel,
          duration: 2700,
          description: "Synthetic O2.2 episode",
          upload_date: "20260301",
        }))
      )};
process.stdout.write(JSON.stringify({ id: ${JSON.stringify(playlist)}, channel_id: ${JSON.stringify(channel)}, channel: "O22 Channel", title: ${JSON.stringify(showName)}, entries }));
`,
      { mode: 0o755 }
    );
    await prisma.config.create({ data: { key: "download.ytdlpPath", value: executable } });
    await prisma.tvdbSeries.create({
      data: {
        id: tvdbId,
        name: showName,
        germanName: showName,
        aliases: "[]",
        expiresAt: new Date(Date.now() + 86_400_000),
        episodes: {
          create: episodeTitles.map((name, i) => ({
            seasonNumber: 1,
            episodeNumber: i + 1,
            name,
            runtime: 45,
          })),
        },
      },
    });

    const post = (body: unknown) =>
      api.POST(
        new NextRequest("http://localhost/api/youtube/catalogue", {
          method: "POST",
          headers: { "content-type": "application/json", "X-Pingufunk-Catalogue": "1" },
          body: JSON.stringify(body),
        })
      );
    const snapshot = async () => {
      const res = await api.GET(new NextRequest("http://localhost/api/youtube/catalogue"));
      expect(res.status).toBe(200);
      return res.json() as Promise<YoutubeSnapshot>;
    };
    const initial = await snapshot();
    const registry = structuredClone(initial.registry);
    registry.channels.push({ id: channel, name: "O22 Channel", enabled: true });
    registry.programMappings.push({
      kind: "series",
      channelId: channel,
      sourceId: playlist,
      name: showName,
      targetId: tvdbId,
      enabled: true,
    });
    const savePayload: YoutubeSave = {
      action: "save",
      revision: initial.revision,
      enabled: true,
      registry,
    };
    expect((await post(savePayload)).status).toBe(200);
    const saved = await snapshot();
    expect((await post({ action: "refresh", revision: saved.revision })).status).toBe(202);
    for (let i = 0; i < 200; i++) {
      if (!(await snapshot()).scan.state.includes("running")) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect((await snapshot()).scan.state).toBe("complete");

    // (a) 25 uncached bound videos: foreground search calls resolver at most 8 times, hands
    //     remaining 17 to demand hook, and reports honest candidateWindowLimited: true.
    const deferredBatches: ApiResultItem[][] = [];
    registerDemandEnrichmentHandler((items) => {
      deferredBatches.push(items);
      return items.length;
    });
    clearEnrichmentMemoryState();
    const firstWindow = await youtubeSearchAdapter.searchWindow(
      [{ fields: ["topic", "title"], query: showName }],
      100,
      { offset: 0 },
      true,
      "youtube"
    );
    expect(firstWindow.coverage.complete).toBe(true);
    expect(firstWindow.coverage.candidateWindowLimited).toBe(true);
    expect(resolvedCalls).toHaveLength(8);
    expect(firstWindow.items).toHaveLength(8);
    for (const item of firstWindow.items) {
      expect(item.audioLanguage).toBe("de");
      expect(item.sourceAudioEvidence?.provider).toBe("youtube");
      expect(item.sourceRef && "selection" in item.sourceRef).toBe(true);
    }
    expect(deferredBatches).toHaveLength(1);
    expect(deferredBatches[0]).toHaveLength(17);

    // (b) Re-searching within the already-warmed window (size=8) makes 0 resolver calls from DB,
    //     and preserves current mappingRevision after a stale SourceEnrichment row so validateYoutubeEnqueue passes!
    resolvedCalls.length = 0;
    deferredBatches.length = 0;
    // Simulate a stale mappingRevision in SourceEnrichment for video 1 while current index moved on.
    const firstHash = urlIdentityHash(`https://www.youtube.com/watch?v=${videoIds[0]}`);
    const firstRow = await prisma.sourceEnrichment.findUniqueOrThrow({
      where: { urlHash: firstHash },
    });
    const staleExtra = JSON.parse(firstRow.extraJson!);
    staleExtra.sourceRef.mappingRevision = "0".repeat(64);
    await prisma.sourceEnrichment.update({
      where: { urlHash: firstHash },
      data: { extraJson: JSON.stringify(staleExtra) },
    });
    clearEnrichmentMemoryState(); // Prove hits come from persisted SourceEnrichment rows in SQLite/PG.
    const warmWindow = await youtubeSearchAdapter.searchWindow(
      [{ fields: ["topic", "title"], query: showName }],
      8,
      { offset: 0 },
      true,
      "youtube"
    );
    expect(resolvedCalls).toHaveLength(0);
    expect(warmWindow.items).toHaveLength(8);
    expect(warmWindow.coverage.complete).toBe(true);
    expect(warmWindow.coverage.candidateWindowLimited).toBe(true);
    expect(deferredBatches[0]).toHaveLength(17);
    const firstRef = warmWindow.items[0].sourceRef!;
    expect("selection" in firstRef).toBe(true);
    if ("selection" in firstRef) {
      expect(firstRef.mappingRevision).not.toBe("0".repeat(64));
      await expect(
        validateYoutubeEnqueue(warmWindow.items[0].url_website, firstRef)
      ).resolves.toBeDefined();
    }

    // size <= 0 short-circuits cleanly without resolver calls, demand triggers, or candidateWindowLimited.
    resolvedCalls.length = 0;
    deferredBatches.length = 0;
    const zeroSizeWindow = await youtubeSearchAdapter.searchWindow(
      [{ fields: ["topic", "title"], query: showName }],
      0,
      { offset: 0 },
      true,
      "youtube"
    );
    expect(zeroSizeWindow.items).toEqual([]);
    expect(zeroSizeWindow.coverage.candidateWindowLimited).toBe(false);
    expect(resolvedCalls).toHaveLength(0);
    expect(deferredBatches).toHaveLength(0);

    // Aborted signal skips foreground yt-dlp probes and demand deferral cleanly.
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    const abortedWindow = await youtubeSearchAdapter.searchWindow(
      [{ fields: ["topic", "title"], query: showName }],
      100,
      { offset: 0, signal: abortCtrl.signal },
      true,
      "youtube"
    );
    expect(resolvedCalls).toHaveLength(0);
    expect(deferredBatches).toHaveLength(0);
    expect(abortedWindow.coverage.candidateWindowLimited).toBe(true);

    // (c) Failing/unresolved videos receive NO fabricated audioLanguage/sourceAudioEvidence and
    //     never abort search with complete: false.
    failingVideos.add(videoIds[8]);
    failingVideos.add(videoIds[9]);
    resolvedCalls.length = 0;
    deferredBatches.length = 0;
    const partialFailWindow = await youtubeSearchAdapter.searchWindow(
      [{ fields: ["topic", "title"], query: showName }],
      100,
      { offset: 0 },
      true,
      "youtube"
    );
    expect(partialFailWindow.coverage.complete).toBe(true);
    expect(resolvedCalls).toHaveLength(8); // videos 9..16 (indices 8..15)
    // 8 cached + 6 newly verified (2 failed are strictly excluded fail-closed).
    expect(partialFailWindow.items).toHaveLength(14);
    for (const item of partialFailWindow.items) {
      expect(failingVideos.has(item.sourceRef?.videoId ?? "")).toBe(false);
      expect(item.audioLanguage).toBe("de");
      expect(item.sourceAudioEvidence?.provider).toBe("youtube");
      expect(item.sourceRef && "selection" in item.sourceRef).toBe(true);
    }
    // Unfiltered RSS/inventory scan (`queries = []`, no `arteSeries`) must return already-warm DB
    // hits with 0 foreground yt-dlp spawns and defer uncached videos non-blockingly.
    resolvedCalls.length = 0;
    deferredBatches.length = 0;
    const rssScanWindow = await youtubeSearchAdapter.searchWindow([], 500, { offset: 0 }, true);
    expect(rssScanWindow.coverage.complete).toBe(true);
    expect(resolvedCalls).toHaveLength(0);
    expect(rssScanWindow.items).toHaveLength(14);
    expect(deferredBatches).toHaveLength(1);
    expect(deferredBatches[0].length).toBeGreaterThan(0);

    failingVideos.clear();

    // (d) warmWantedInventoryEnrichment warms missing monitored YouTube episodes (up to 12/run),
    //     and strictly no-ops when PINGUFUNK_WRITES_ENABLED=0 or provider.youtube.enabled !== "true".
    await prisma.sourceEnrichment.deleteMany();
    clearEnrichmentMemoryState();
    await prisma.arrSeries.create({
      data: {
        tvdbId,
        sonarrId: 1,
        title: showName,
        aliasesJson: "[]",
        monitored: true,
        episodes: {
          create: episodeTitles.map((name, i) => ({
            sonarrEpisodeId: 1000 + i,
            seasonNumber: 1,
            episodeNumber: i + 1,
            title: name,
            monitored: true,
            // Episodes 1..10 already owned; episodes 11..25 (15 episodes) are missing/wanted.
            hasFile: i < 10,
          })),
        },
      },
    });
    const emptyMediathekStore = {
      status: async () => ({
        backend: provider,
        itemCount: 0,
        lastFullSyncAt: null,
        lastDiffSyncAt: null,
        lastSyncError: null,
        filmlisteTimestamp: 0,
        inProgress: false,
      }),
      search: async () => [],
    } as unknown as CatalogueStore;

    // Read-only write gate: 0 resolver calls, 0 DB writes.
    resolvedCalls.length = 0;
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    expect(await warmWantedInventoryEnrichment({ store: emptyMediathekStore })).toEqual({
      candidates: 0,
      enriched: 0,
    });
    expect(resolvedCalls).toHaveLength(0);

    // Disabled YouTube provider: 0 resolver calls.
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    await prisma.config.update({
      where: { key: YOUTUBE_ENABLED_KEY },
      data: { value: "false" },
    });
    clearSettingsCache();
    expect(await warmWantedInventoryEnrichment({ store: emptyMediathekStore })).toEqual({
      candidates: 0,
      enriched: 0,
    });
    expect(resolvedCalls).toHaveLength(0);

    // Enabled YouTube provider: respects caller maxCandidates when smaller than 12.
    await prisma.config.update({
      where: { key: YOUTUBE_ENABLED_KEY },
      data: { value: "true" },
    });
    clearSettingsCache();
    const cappedWarmRun = await warmWantedInventoryEnrichment({
      store: emptyMediathekStore,
      maxCandidates: 2,
    });
    expect(cappedWarmRun).toEqual({ candidates: 15, enriched: 2 });
    expect(resolvedCalls).toEqual(videoIds.slice(10, 12));

    // Next warmup run with default cap warms at most 12 of the remaining 13 wanted missing episodes.
    resolvedCalls.length = 0;
    const warmRun = await warmWantedInventoryEnrichment({ store: emptyMediathekStore });
    expect(warmRun).toEqual({ candidates: 15, enriched: 12 });
    expect(resolvedCalls).toHaveLength(12);
    expect(resolvedCalls).toEqual(videoIds.slice(12, 24));
    expect(await prisma.sourceEnrichment.count({ where: { sourceModule: "youtube" } })).toBe(14);

    // Final warmup run picks up the last remaining uncached wanted episode (0 re-probes of cached 14).
    resolvedCalls.length = 0;
    const secondWarmRun = await warmWantedInventoryEnrichment({ store: emptyMediathekStore });
    expect(secondWarmRun).toEqual({ candidates: 15, enriched: 1 });
    expect(resolvedCalls).toEqual(videoIds.slice(24, 25));
    expect(await prisma.sourceEnrichment.count({ where: { sourceModule: "youtube" } })).toBe(15);

    // Corrupt/legacy YouTube status="ok" row without verified extraJson.sourceRef.selection must be
    // treated as unsettled and self-healed by warmWantedInventoryEnrichment instead of skipped.
    const corruptHash = urlIdentityHash(`https://www.youtube.com/watch?v=${videoIds[10]}`);
    await prisma.sourceEnrichment.update({
      where: { urlHash: corruptHash },
      data: { extraJson: null },
    });
    clearEnrichmentMemoryState();
    resolvedCalls.length = 0;
    const healWarmRun = await warmWantedInventoryEnrichment({ store: emptyMediathekStore });
    expect(healWarmRun).toEqual({ candidates: 15, enriched: 1 });
    expect(resolvedCalls).toEqual([videoIds[10]]);
    const healedRow = await prisma.sourceEnrichment.findUniqueOrThrow({
      where: { urlHash: corruptHash },
    });
    expect(healedRow.extraJson).toContain(videoIds[10]);
  }, 60000);
