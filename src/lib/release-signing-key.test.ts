import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJobSpec } from "@/lib/job-spec";
import { CredentialConfigurationError } from "@/lib/credential-settings";
import {
  clearReleaseSigningKeyCache,
  createInMemoryReleaseSigningKeyStore,
  getReleaseSigningKey,
  getReleaseTokenSecretStatus,
  setReleaseSigningKeyStoreForTests,
} from "./release-signing-key";
import {
  decodeReleaseFromSearchParams,
  decodeReleaseToken,
  encodeReleaseToken,
  MAX_RELEASE_TOKEN_LENGTH,
  ReleaseTokenError,
  type NzbRelease,
} from "@/protocol/nzb-release";

describe("release signing key resolution and HMAC-SHA256 v2 release tokens (R1.3)", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    delete process.env.PINGUFUNK_TOKEN_SECRET;
    delete process.env.PINGUFUNK_TOKEN_SECRET_FILE;
    delete process.env.PINGUFUNK_API_KEY;
    delete process.env.PINGUFUNK_API_KEY_FILE;
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    setReleaseSigningKeyStoreForTests(createInMemoryReleaseSigningKeyStore());
    clearReleaseSigningKeyCache();
  });

  afterEach(() => {
    setReleaseSigningKeyStoreForTests(null);
    clearReleaseSigningKeyCache();
    vi.unstubAllEnvs();
  });

  it("resolves signing key in strict priority order: PINGUFUNK_TOKEN_SECRET > PINGUFUNK_API_KEY > persistent DB CSPRNG key", async () => {
    const store = createInMemoryReleaseSigningKeyStore();
    const persistSpy = vi.spyOn(store, "persistHexKeyIfMissing");
    setReleaseSigningKeyStoreForTests(store);

    // 1. Without env keys in write mode: creates and persists a single 256-bit CSPRNG key in DB.
    const dbKeyFirst = await getReleaseSigningKey();
    expect(dbKeyFirst).toHaveLength(32);
    expect(persistSpy).toHaveBeenCalledTimes(1);

    // Reuses persisted DB key across cache clears without regenerating.
    clearReleaseSigningKeyCache();
    const dbKeySecond = await getReleaseSigningKey();
    expect(dbKeySecond.equals(dbKeyFirst)).toBe(true);
    expect(persistSpy).toHaveBeenCalledTimes(1);

    // 2. PINGUFUNK_API_KEY takes precedence over DB key.
    vi.stubEnv("PINGUFUNK_API_KEY", "api-key-secret-alpha-123456");
    const apiKeyDerived = await getReleaseSigningKey();
    expect(apiKeyDerived).toHaveLength(32);
    expect(apiKeyDerived.equals(dbKeyFirst)).toBe(false);

    // 3. Explicit PINGUFUNK_TOKEN_SECRET takes precedence over PINGUFUNK_API_KEY.
    vi.stubEnv("PINGUFUNK_TOKEN_SECRET", "dedicated-token-secret-beta-654321");
    const dedicatedDerived = await getReleaseSigningKey();
    expect(dedicatedDerived).toHaveLength(32);
    expect(dedicatedDerived.equals(apiKeyDerived)).toBe(false);
    expect(dedicatedDerived.equals(dbKeyFirst)).toBe(false);
  });

  it("supports PINGUFUNK_TOKEN_SECRET_FILE and fails closed on unreadable or conflicting configuration", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pf-token-secret-"));
    try {
      const secretFile = path.join(dir, "token.secret");
      await fs.writeFile(secretFile, "file-based-release-token-secret-999\n", { mode: 0o600 });
      vi.stubEnv("PINGUFUNK_TOKEN_SECRET_FILE", secretFile);

      expect(await getReleaseTokenSecretStatus()).toBe("present");
      const key = await getReleaseSigningKey();
      expect(key).toHaveLength(32);

      // Conflicting direct env + *_FILE fails closed.
      vi.stubEnv("PINGUFUNK_TOKEN_SECRET", "inline-conflict");
      await expect(getReleaseSigningKey()).rejects.toThrow(CredentialConfigurationError);
      expect(await getReleaseTokenSecretStatus()).toBe("invalid");

      // Missing secret file fails closed without throwing out of status probe.
      vi.stubEnv("PINGUFUNK_TOKEN_SECRET", "");
      delete process.env.PINGUFUNK_TOKEN_SECRET;
      vi.stubEnv("PINGUFUNK_TOKEN_SECRET_FILE", path.join(dir, "does-not-exist.secret"));
      await expect(getReleaseSigningKey()).rejects.toThrow(CredentialConfigurationError);
      expect(await getReleaseTokenSecretStatus()).toBe("invalid");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("uses a process-ephemeral CSPRNG key in read-only cold start without DB writes or DATABASE_URL derivation", async () => {
    const store = createInMemoryReleaseSigningKeyStore(null);
    const readSpy = vi.spyOn(store, "readHexKey");
    const persistSpy = vi.spyOn(store, "persistHexKeyIfMissing");
    setReleaseSigningKeyStoreForTests(store);

    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    vi.stubEnv("DATABASE_URL", "file:/data/rundfunkarr.db");

    const ephemeral1 = await getReleaseSigningKey();
    const ephemeral1Again = await getReleaseSigningKey();
    expect(ephemeral1).toHaveLength(32);
    expect(ephemeral1Again.equals(ephemeral1)).toBe(true);
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(persistSpy).not.toHaveBeenCalled();

    // Clearing in-process cache simulates a fresh cold start -> new CSPRNG key, never deterministic from DATABASE_URL.
    clearReleaseSigningKeyCache();
    const ephemeral2 = await getReleaseSigningKey();
    expect(ephemeral2).toHaveLength(32);
    expect(ephemeral2.equals(ephemeral1)).toBe(false);
    expect(persistSpy).not.toHaveBeenCalled();
  });

  it("signs v2 tokens with HMAC-SHA256 and rejects tampered, wrong-key, unsigned, and legacy encodedUrl params", async () => {
    vi.stubEnv("PINGUFUNK_TOKEN_SECRET", "primary-signing-secret-r13");
    const keyA = await getReleaseSigningKey();
    vi.stubEnv("PINGUFUNK_TOKEN_SECRET", "rotated-signing-secret-r13");
    const keyB = await getReleaseSigningKey();

    const release: NzbRelease = {
      title: "Tatort.S2026E01.1080p.WEB.h264-ARD",
      url: "https://cdn.ardmediathek.de/video/tatort-2026-01.mp4",
      category: "TV > HD",
      language: "German",
      sizeBytes: 1_500_000_000,
      mediaExpectations: createJobSpec({
        url: "https://cdn.ardmediathek.de/video/tatort-2026-01.mp4",
        audioLanguage: "deu",
      }),
    };

    const token = encodeReleaseToken(release, keyA);
    expect(token.startsWith("v2.")).toBe(true);
    expect(token.split(".")).toHaveLength(3);
    expect(decodeReleaseToken(token, keyA)).toEqual(release);

    // Wrong key fails closed.
    expect(decodeReleaseToken(token, keyB)).toBeNull();

    // Tampering with payload or signature fails closed.
    const [ver, payload, sig] = token.split(".");
    const flippedChar = payload[0] === "A" ? "B" : "A";
    expect(decodeReleaseToken(`${ver}.${flippedChar}${payload.slice(1)}.${sig}`, keyA)).toBeNull();
    const flippedSigChar = sig[0] === "A" ? "B" : "A";
    expect(
      decodeReleaseToken(`${ver}.${payload}.${flippedSigChar}${sig.slice(1)}`, keyA)
    ).toBeNull();

    // Legacy unsigned v1 format (`v1.<payload>`) is rejected.
    expect(decodeReleaseToken(`v1.${payload}`, keyA)).toBeNull();
    expect(decodeReleaseToken(payload, keyA)).toBeNull();

    // Legacy unsigned query parameters fail closed as "invalid" (never decoded).
    const legacyParams = new URLSearchParams({
      encodedUrl: Buffer.from(release.url).toString("base64"),
      encodedTitle: Buffer.from(release.title).toString("base64"),
    });
    expect(decodeReleaseFromSearchParams(legacyParams, keyA)).toEqual({
      ok: false,
      reason: "invalid",
    });

    // Signed ?id= and ?token= both decode cleanly; missing params report "missing".
    expect(decodeReleaseFromSearchParams(new URLSearchParams({ id: token }), keyA)).toEqual({
      ok: true,
      release,
    });
    expect(decodeReleaseFromSearchParams(new URLSearchParams({ token }), keyA)).toEqual({
      ok: true,
      release,
    });
    expect(decodeReleaseFromSearchParams(new URLSearchParams(), keyA)).toEqual({
      ok: false,
      reason: "missing",
    });
  });

  it("enforces MAX_RELEASE_TOKEN_LENGTH by dropping only optional metadata or throwing ReleaseTokenError", async () => {
    const key = Buffer.alloc(32, 0x42);

    // Construct an incompressible high-entropy URL that fits only once optional category/language are omitted.
    const incompressibleUrl = (byteCount: number, seed: number): string => {
      let hex = "";
      let state = seed >>> 0;
      for (let i = 0; i < byteCount; i++) {
        state = Math.imul(state ^ (state >>> 15), 0x85ebca6b) >>> 0;
        hex += (state & 0xff).toString(16).padStart(2, "0");
      }
      return `https://cdn.example.invalid/stream/${hex}.mp4`;
    };

    const expectations = createJobSpec({
      url: "https://cdn.example.invalid/stream/seed.mp4",
      audioLanguage: "deu",
    });

    // Find an incompressible metadata-padded release that exceeds 2048 with optional metadata,
    // fits <= 2048 without optional metadata, and never truncates url or mediaExpectations.
    const borderlineUrl = incompressibleUrl(1200, 0x9e3779b9);
    const largeOptionalCategory = `TV > ${incompressibleUrl(400, 0x243f6a88).slice(35)}`;
    const borderlineRelease: NzbRelease = {
      title: "Borderline.Release.S01E01.1080p.WEB.h264-ARD",
      url: borderlineUrl,
      category: largeOptionalCategory,
      language: "German",
      mediaExpectations: expectations,
    };

    const compactToken = encodeReleaseToken(borderlineRelease, key);
    expect(compactToken.length).toBeLessThanOrEqual(MAX_RELEASE_TOKEN_LENGTH);
    const decoded = decodeReleaseToken(compactToken, key);
    expect(decoded).not.toBeNull();
    expect(decoded?.url).toBe(borderlineUrl);
    expect(decoded?.title).toBe(borderlineRelease.title);
    expect(decoded?.mediaExpectations).toEqual(expectations);
    expect(decoded?.category).toBeUndefined();
    expect(decoded?.language).toBeUndefined();

    // Identity payload that still exceeds MAX_RELEASE_TOKEN_LENGTH throws ReleaseTokenError deterministically.
    const oversizedUrl = incompressibleUrl(2200, 0x85a308d3);
    expect(() =>
      encodeReleaseToken(
        {
          title: "Oversized.Release.S01E01.1080p.WEB.h264-ARD",
          url: oversizedUrl,
          mediaExpectations: expectations,
        },
        key
      )
    ).toThrow(ReleaseTokenError);
  });
});
