import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { jobDiagnosisSchema } from "@/lib/job-diagnostics";
import { serializeJobSpec } from "@/lib/job-spec";

const { findUniqueMock, diagnoseArrImportMock, getDownloadBasePathMock } = vi.hoisted(() => ({
  findUniqueMock: vi.fn(),
  diagnoseArrImportMock: vi.fn(),
  getDownloadBasePathMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    download: {
      findUnique: findUniqueMock,
    },
  },
}));

vi.mock("@/inventory/arr-import-diagnostics", () => ({
  diagnoseArrImport: diagnoseArrImportMock,
}));

vi.mock("@/lib/download-paths", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/download-paths")>();
  return {
    ...actual,
    getDownloadBasePath: getDownloadBasePathMock,
  };
});

import { jobDirectoryName } from "@/lib/download-paths";
import { GET } from "./route";

const VALID_UUID = "11111111-2222-4333-8444-555555555555";

describe("/api/downloads/[id]/diagnostics route + real getJobDiagnosis", () => {
  let baseDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    baseDir = realpathSync(mkdtempSync(path.join(tmpdir(), "pf-job-diag-")));
    getDownloadBasePathMock.mockResolvedValue(baseDir);
    diagnoseArrImportMock.mockResolvedValue({
      state: "reported_import",
      reason: "api_file_associated",
    });
  });

  afterEach(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  it("rejects malformed UUIDs and unexpected query parameters with 400 + no-store", async () => {
    const badIdRes = await GET(
      new NextRequest("http://localhost:3000/api/downloads/not-a-uuid/diagnostics"),
      { params: Promise.resolve({ id: "not-a-uuid" }) }
    );
    expect(badIdRes.status).toBe(400);
    expect(badIdRes.headers.get("cache-control")).toBe("no-store");
    expect(findUniqueMock).not.toHaveBeenCalled();

    const extraQueryRes = await GET(
      new NextRequest(`http://localhost:3000/api/downloads/${VALID_UUID}/diagnostics?raw=1`),
      { params: Promise.resolve({ id: VALID_UUID }) }
    );
    expect(extraQueryRes.status).toBe(400);
    expect(extraQueryRes.headers.get("cache-control")).toBe("no-store");
    expect(findUniqueMock).not.toHaveBeenCalled();
  });

  it("returns 404 when no job exists for a valid UUID", async () => {
    findUniqueMock.mockResolvedValueOnce(null);

    const res = await GET(
      new NextRequest(`http://localhost:3000/api/downloads/${VALID_UUID}/diagnostics`),
      { params: Promise.resolve({ id: VALID_UUID }) }
    );
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "Auftrag nicht gefunden." });
  });

  it("verifies real on-disk completed files against jobDiagnosisSchema and detects size tamper, symlinks, traversal, and missing files", async () => {
    const jobDir = path.join(baseDir, "sonarr", jobDirectoryName("Test.Release", VALID_UUID));
    const validFile = path.join(jobDir, "Test.Release.mkv");
    const payload = Buffer.from("synthetic-mkv-bytes-123456");
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(validFile, payload);

    // 1. Valid regular file with exact BigInt size match
    findUniqueMock.mockResolvedValueOnce({
      id: VALID_UUID,
      title: "Test.Release",
      category: "sonarr",
      status: "completed",
      size: BigInt(payload.byteLength),
      filePath: validFile,
      mediaExpectations: serializeJobSpec({
        schema: "job_spec_v1",
        transport: "mp4",
        audioLanguage: "de",
      }),
      error: null,
    });
    const okRes = await GET(
      new NextRequest(`http://localhost:3000/api/downloads/${VALID_UUID}/diagnostics`),
      { params: Promise.resolve({ id: VALID_UUID }) }
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    const parsed = jobDiagnosisSchema.parse(await okRes.json());
    expect(parsed).toMatchObject({
      version: 1,
      job: "completed",
      file: "present",
      reason: null,
      import: { state: "reported_import", reason: "api_file_associated" },
    });

    // 2. Size mismatch on disk -> file: "unsafe"
    findUniqueMock.mockResolvedValueOnce({
      id: VALID_UUID,
      title: "Test.Release",
      category: "sonarr",
      status: "completed",
      size: BigInt(payload.byteLength + 999),
      filePath: validFile,
      mediaExpectations: null,
      error: null,
    });
    const tampered = jobDiagnosisSchema.parse(
      await (
        await GET(
          new NextRequest(`http://localhost:3000/api/downloads/${VALID_UUID}/diagnostics`),
          {
            params: Promise.resolve({ id: VALID_UUID }),
          }
        )
      ).json()
    );
    expect(tampered.file).toBe("unsafe");

    // 3. Symlink at filePath -> file: "unsafe"
    const linkPath = path.join(jobDir, "linked.mkv");
    symlinkSync(validFile, linkPath);
    findUniqueMock.mockResolvedValueOnce({
      id: VALID_UUID,
      title: "Test.Release",
      category: "sonarr",
      status: "completed",
      size: BigInt(payload.byteLength),
      filePath: linkPath,
      mediaExpectations: null,
      error: null,
    });
    const symlinkDiag = jobDiagnosisSchema.parse(
      await (
        await GET(
          new NextRequest(`http://localhost:3000/api/downloads/${VALID_UUID}/diagnostics`),
          {
            params: Promise.resolve({ id: VALID_UUID }),
          }
        )
      ).json()
    );
    expect(symlinkDiag.file).toBe("unsafe");

    // 4. Path outside download base -> file: "unsafe"
    findUniqueMock.mockResolvedValueOnce({
      id: VALID_UUID,
      title: "Test.Release",
      category: "sonarr",
      status: "completed",
      size: BigInt(10),
      filePath: "/etc/hosts",
      mediaExpectations: null,
      error: null,
    });
    const traversalDiag = jobDiagnosisSchema.parse(
      await (
        await GET(
          new NextRequest(`http://localhost:3000/api/downloads/${VALID_UUID}/diagnostics`),
          {
            params: Promise.resolve({ id: VALID_UUID }),
          }
        )
      ).json()
    );
    expect(traversalDiag.file).toBe("unsafe");

    // 5. Missing filePath -> file: "missing"
    findUniqueMock.mockResolvedValueOnce({
      id: VALID_UUID,
      title: "Test.Release",
      category: "sonarr",
      status: "completed",
      size: BigInt(10),
      filePath: null,
      mediaExpectations: null,
      error: null,
    });
    const missingDiag = jobDiagnosisSchema.parse(
      await (
        await GET(
          new NextRequest(`http://localhost:3000/api/downloads/${VALID_UUID}/diagnostics`),
          {
            params: Promise.resolve({ id: VALID_UUID }),
          }
        )
      ).json()
    );
    expect(missingDiag.file).toBe("missing");
  });

  it("reports corrupt mediaExpectations as conflicting, classifies failed transfers, and enforces 8-slot capacity + redacted 503", async () => {
    // 1. Corrupt persisted mediaExpectations JSON -> conflicting without throwing
    findUniqueMock.mockResolvedValueOnce({
      id: VALID_UUID,
      title: "Corrupt.Job",
      category: "sonarr",
      status: "failed",
      size: BigInt(0),
      filePath: null,
      mediaExpectations: "{not-valid-json",
      error: "Download failed: HTTP 404",
    });
    const corruptDiag = jobDiagnosisSchema.parse(
      await (
        await GET(
          new NextRequest(`http://localhost:3000/api/downloads/${VALID_UUID}/diagnostics`),
          {
            params: Promise.resolve({ id: VALID_UUID }),
          }
        )
      ).json()
    );
    expect(corruptDiag).toMatchObject({
      job: "failed",
      file: "unverified",
      reason: "transfer_failed",
      import: { state: "conflicting", reason: "file_mismatch" },
    });
    expect(diagnoseArrImportMock).not.toHaveBeenCalled();

    // 2. Backend DB failure -> redacted 503 without leaking error message
    findUniqueMock.mockRejectedValueOnce(new Error("DB timeout secret=xyz"));
    const errRes = await GET(
      new NextRequest(`http://localhost:3000/api/downloads/${VALID_UUID}/diagnostics`),
      { params: Promise.resolve({ id: VALID_UUID }) }
    );
    expect(errRes.status).toBe(503);
    expect(errRes.headers.get("cache-control")).toBe("no-store");
    const errBody = (await errRes.json()) as { error: string };
    expect(errBody).toEqual({ error: "Diagnose derzeit nicht verfügbar." });
    expect(errBody.error).not.toContain("xyz");

    // 3. Coalescing cap: 8 concurrent distinct jobs saturate capacity; 9th returns 503
    const resolvers: Array<() => void> = [];
    findUniqueMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(() => resolve(null));
        })
    );
    const inFlight = Array.from({ length: 8 }, (_, idx) => {
      const id = `11111111-2222-4333-8444-55555555550${idx}`;
      return GET(new NextRequest(`http://localhost:3000/api/downloads/${id}/diagnostics`), {
        params: Promise.resolve({ id }),
      });
    });
    const ninthId = "11111111-2222-4333-8444-555555555599";
    const ninthRes = await GET(
      new NextRequest(`http://localhost:3000/api/downloads/${ninthId}/diagnostics`),
      { params: Promise.resolve({ id: ninthId }) }
    );
    expect(ninthRes.status).toBe(503);
    for (const release of resolvers) release();
    const settled = await Promise.all(inFlight);
    expect(settled.every((res) => res.status === 404)).toBe(true);
  });

  it("returns HTTP 200 without crashing for paused and legacy processing jobs (R3.4)", async () => {
    for (const status of ["paused", "processing"] as const) {
      findUniqueMock.mockResolvedValueOnce({
        id: VALID_UUID,
        title: `Job.${status}`,
        category: "sonarr",
        status,
        size: BigInt(0),
        filePath: null,
        mediaExpectations: null,
        error: null,
      });
      const res = await GET(
        new NextRequest(`http://localhost:3000/api/downloads/${VALID_UUID}/diagnostics`),
        { params: Promise.resolve({ id: VALID_UUID }) }
      );
      expect(res.status).toBe(200);
      const body = jobDiagnosisSchema.parse(await res.json());
      expect(body.job).toBe(status);
      expect(body.file).toBe("unverified");
    }
  });
});
