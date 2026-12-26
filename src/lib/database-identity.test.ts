import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  bumpDatabaseRuntimeGeneration,
  getDatabaseCacheScope,
  getDatabaseIdentity,
  getDatabaseRuntimeGeneration,
} from "./database-identity";

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

it("resolves identical one-way SHA-256 identity for DATABASE_URL_FILE and direct DATABASE_URL", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pf-db-identity-"));
  tempDirs.push(dir);
  const pgUrl = "postgresql://pguser:super-secret-pass@db.internal:5432/pingufunk";
  const secretPath = path.join(dir, "db-url.secret");
  writeFileSync(secretPath, `${pgUrl}\n`, "utf8");

  vi.stubEnv("DATABASE_PROVIDER", undefined);
  vi.stubEnv("DATABASE_URL", undefined);
  vi.stubEnv("DATABASE_URL_FILE", secretPath);
  const fromFile = getDatabaseIdentity();

  vi.stubEnv("DATABASE_URL_FILE", undefined);
  vi.stubEnv("DATABASE_URL", pgUrl);
  const fromDirect = getDatabaseIdentity();

  expect(fromFile).toMatch(/^[a-f0-9]{64}$/);
  expect(fromFile).toBe(fromDirect);
  expect(fromFile).not.toContain("super-secret-pass");
  expect(fromFile).not.toContain("db.internal");

  vi.stubEnv("DATABASE_URL", "file:./other.sqlite");
  const fromSqlite = getDatabaseIdentity();
  expect(fromSqlite).toMatch(/^[a-f0-9]{64}$/);
  expect(fromSqlite).not.toBe(fromFile);
});

it("returns null fail-safe on conflicting or unreadable database configuration without throwing", () => {
  vi.stubEnv("DATABASE_URL", "file:./one.sqlite");
  vi.stubEnv("DATABASE_URL_FILE", "/nonexistent/secret-file");
  expect(getDatabaseIdentity()).toBeNull();
});

it("advances getDatabaseCacheScope on Prisma runtime generation bump while keeping getDatabaseIdentity stable", () => {
  vi.stubEnv("DATABASE_PROVIDER", undefined);
  vi.stubEnv("DATABASE_URL_FILE", undefined);
  vi.stubEnv("DATABASE_URL", "file:./same-schema.sqlite");

  const identityBefore = getDatabaseIdentity();
  const genBefore = getDatabaseRuntimeGeneration();
  const scopeBefore = getDatabaseCacheScope();

  const genAfter = bumpDatabaseRuntimeGeneration();
  const scopeAfter = getDatabaseCacheScope();

  expect(genAfter).toBe(genBefore + 1);
  expect(getDatabaseIdentity()).toBe(identityBefore);
  expect(scopeAfter).not.toBe(scopeBefore);
  expect(scopeAfter).toBe(`${identityBefore}:${genAfter}`);
});
