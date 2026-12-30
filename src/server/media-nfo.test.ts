import * as fs from "node:fs/promises";
import * as http from "node:http";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildFfmetadataChapters,
  buildKodiNfoXml,
  detectCoverArtMimeFromBytes,
  stageCoverArtForDownload,
  stageNfoSidecarFile,
} from "./media-nfo";

const servers: http.Server[] = [];
const dirs: string[] = [];

async function startServer(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("Media NFO writer, chapters FFMETADATA, and SSRF-safe cover-art staging (R4.4b)", () => {
  it("generates XML-escaped Kodi/Jellyfin/Plex <episodedetails> and <movie> NFO files", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "pingufunk-nfo-"));
    dirs.push(dir);

    const epXml = buildKodiNfoXml({
      title: "Tatort.S2026E01",
      show: "Tatort",
      season: 2026,
      episode: 1,
      episodeTitle: "Schatten & Licht <Teil 1>",
      date: "2026-03-08",
      broadcaster: "ARD",
      description: 'Ein Fall für "Münster" & Team.',
    });
    expect(epXml).toContain("<episodedetails>");
    expect(epXml).toContain("<title>Schatten &amp; Licht &lt;Teil 1&gt;</title>");
    expect(epXml).toContain("<showtitle>Tatort</showtitle>");
    expect(epXml).toContain("<season>2026</season>");
    expect(epXml).toContain("<episode>1</episode>");
    expect(epXml).toContain("<aired>2026-03-08</aired>");
    expect(epXml).toContain("<studio>ARD</studio>");

    const moviePath = await stageNfoSidecarFile(dir, "Film.2025", {
      title: "Große Freiheit",
      date: "2025-11-20",
      broadcaster: "ARTE",
      description: "Drama",
    });
    const movieXml = await fs.readFile(moviePath, "utf8");
    expect(movieXml).toContain("<movie>");
    expect(movieXml).toContain("<premiered>2025-11-20</premiered>");
    expect(movieXml).toContain("<year>2025</year>");
    expect(movieXml).toContain("<studio>ARTE</studio>");
  });

  it("formats FFMETADATA1 chapter markers with proper escaping", () => {
    const ffmeta = buildFfmetadataChapters([
      { startMs: 0, endMs: 60_000, title: "Intro; Teil=1" },
      { startMs: 60_000, endMs: 180_000, title: "Hauptteil" },
    ]);
    expect(ffmeta).toContain(";FFMETADATA1");
    expect(ffmeta).toContain("TIMEBASE=1/1000");
    expect(ffmeta).toContain("START=0");
    expect(ffmeta).toContain("END=60000");
    expect(ffmeta).toContain("title=Intro\\; Teil\\=1");
  });

  it("verifies cover-art magic bytes, rejects HTML/non-images, and enforces SSRF checks fail-closed", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "pingufunk-cover-"));
    dirs.push(dir);

    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    expect(detectCoverArtMimeFromBytes(pngBytes)).toBe("image/png");
    expect(detectCoverArtMimeFromBytes(Buffer.from("<html>not an image</html>"))).toBeNull();

    const base = await startServer((req, res) => {
      if (req.url === "/valid.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(pngBytes);
        return;
      }
      if (req.url === "/fake.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end("<html>spoofed mime</html>");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const staged = await stageCoverArtForDownload(`${base}/valid.png`, dir, "Show.S01E01");
    expect(staged).not.toBeNull();
    expect(staged?.mimeType).toBe("image/png");
    expect(staged?.path.endsWith(".png")).toBe(true);

    // Spoofed Content-Type with non-image bytes fails closed (returns null, no file created).
    expect(await stageCoverArtForDownload(`${base}/fake.png`, dir, "Fake.S01E01")).toBeNull();

    // Private/metadata SSRF target fails closed outside loopback test allowance.
    vi.stubEnv("VITEST", "");
    expect(
      await stageCoverArtForDownload(
        "http://169.254.169.254/latest/meta-data",
        dir,
        "Blocked.S01E01"
      )
    ).toBeNull();
  });
});
