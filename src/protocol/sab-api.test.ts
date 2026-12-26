import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { InvalidDownloadInputError } from "@/lib/download-paths";
import { encodeReleaseToken } from "@/protocol/nzb-release";
import { isMutatingSabGet, parseSabIdList, resolveInternalAddUrl } from "./sab-request-parsers";
import { GET, POST } from "./sab-api";

describe("protocol/sab-request-parsers & sab-api contracts", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("resolveInternalAddUrl enforces same-origin / PINGUFUNK_PUBLIC_URL subpath and rejects SSRF, userinfo, and foreign paths", () => {
    const token = encodeReleaseToken({
      title: "Tatort.S01E01.1080p.WEB.h264-MED",
      url: "https://cdn.ardmediathek.de/video/tatort.mp4",
    });
    const req = new NextRequest("http://localhost:3000/api?mode=addurl");

    // Accepts same-origin /api/newznab, /api/newznab/api, and legacy fake_nzb_download
    const resolved = resolveInternalAddUrl(
      `http://localhost:3000/api/newznab?t=get&id=${token}&apikey=ignored`,
      req
    );
    expect(resolved.title).toBe("Tatort.S01E01.1080p.WEB.h264-MED");
    expect(resolved.url).toBe("https://cdn.ardmediathek.de/video/tatort.mp4");

    const resolvedAlias = resolveInternalAddUrl(
      `http://localhost:3000/api/newznab/api?t=get&id=${token}`,
      req
    );
    expect(resolvedAlias.title).toBe(resolved.title);

    const resolvedLegacy = resolveInternalAddUrl(
      `http://localhost:3000/api/newznab/fake_nzb_download?id=${token}`,
      req
    );
    expect(resolvedLegacy.title).toBe(resolved.title);

    // Accepts PINGUFUNK_PUBLIC_URL with subpath, rejects outside that subpath
    vi.stubEnv("PINGUFUNK_PUBLIC_URL", "https://media.example.org/pingufunk");
    const resolvedPublic = resolveInternalAddUrl(
      `https://media.example.org/pingufunk/api/newznab?t=get&id=${token}`,
      req
    );
    expect(resolvedPublic.title).toBe(resolved.title);
    expect(() =>
      resolveInternalAddUrl(`https://media.example.org/other/api/newznab?t=get&id=${token}`, req)
    ).toThrow(InvalidDownloadInputError);

    // Rejects SSRF external host, userinfo, non-HTTP schemes, non-get paths, and malformed tokens
    const rejectedUrls = [
      `https://attacker.example/api/newznab?t=get&id=${token}`,
      `http://user:pass@localhost:3000/api/newznab?t=get&id=${token}`,
      `file:///etc/passwd`,
      `http://localhost:3000/api/settings?t=get&id=${token}`,
      `http://localhost:3000/api/newznab?t=tvsearch&id=${token}`,
      `http://localhost:3000/api/newznab?t=get&id=!!!bad!!!`,
      "not a url",
    ];
    for (const url of rejectedUrls) {
      expect(() => resolveInternalAddUrl(url, req)).toThrow(InvalidDownloadInputError);
    }
  });

  it("parseSabIdList deduplicates valid IDs, supports 'all', and rejects oversized or malformed lists", () => {
    expect(parseSabIdList(null)).toBeNull();
    expect(parseSabIdList("   ")).toBeNull();
    expect(parseSabIdList("all")).toBe("all");
    expect(parseSabIdList("id-1, id-2, id-1, id_3")).toEqual(["id-1", "id-2", "id_3"]);

    const overLimit = Array.from({ length: 101 }, (_, idx) => `id_${idx}`).join(",");
    expect(() => parseSabIdList(overLimit)).toThrow(InvalidDownloadInputError);
    expect(() => parseSabIdList("valid,../escape")).toThrow(InvalidDownloadInputError);
    expect(() => parseSabIdList("valid,bad/id")).toThrow(InvalidDownloadInputError);
  });

  it("classifies mutating SAB GET modes accurately", () => {
    expect(isMutatingSabGet("pause", null)).toBe(true);
    expect(isMutatingSabGet("resume", null)).toBe(true);
    expect(isMutatingSabGet("addurl", "https://example")).toBe(true);
    expect(isMutatingSabGet("config", "set_speedlimit")).toBe(true);
    expect(isMutatingSabGet("queue", "delete")).toBe(true);
    expect(isMutatingSabGet("history", "retry")).toBe(true);

    expect(isMutatingSabGet("version", null)).toBe(false);
    expect(isMutatingSabGet("get_config", null)).toBe(false);
    expect(isMutatingSabGet("queue", null)).toBe(false);
    expect(isMutatingSabGet("history", null)).toBe(false);
  });

  it("serves mode=version publicly with no-store, blocks cross-origin CSRF (403), and enforces maintenance mode (503)", async () => {
    const versionRes = await GET(new NextRequest("http://localhost:3000/api?mode=version"));
    expect(versionRes.status).toBe(200);
    expect(versionRes.headers.get("cache-control")).toBe("no-store");
    expect(await versionRes.json()).toEqual({ version: "4.3.3" });

    const csrfGetRes = await GET(
      new NextRequest("http://localhost:3000/api?mode=pause", {
        headers: { origin: "https://evil.example", host: "localhost:3000" },
      })
    );
    expect(csrfGetRes.status).toBe(403);

    const csrfPostRes = await POST(
      new NextRequest("http://localhost:3000/api?mode=addfile", {
        method: "POST",
        headers: { origin: "https://evil.example", host: "localhost:3000" },
      })
    );
    expect(csrfPostRes.status).toBe(403);

    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    const maintPostRes = await POST(
      new NextRequest("http://localhost:3000/api?mode=addfile", { method: "POST" })
    );
    expect(maintPostRes.status).toBe(503);
  });
});
