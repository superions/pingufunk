import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createPostgresqlClient } from "../../scripts/create-prisma-client.mjs";
import { assertDisposablePostgresUrl } from "../fixtures/postgresql-url-guard";

const required = process.env.PINGUFUNK_REQUIRE_PG_TESTS === "1";
const testUrl = process.env.PINGUFUNK_TEST_DENIED_URL;
if (!required) {
  throw new Error("PostgreSQL write boundary test requires PINGUFUNK_REQUIRE_PG_TESTS=1");
}
assertDisposablePostgresUrl(testUrl, {
  databasePath: "/pingufunk_qa",
  username: "pingufunk_qa_denied",
  errorMessage: "A loopback disposable denied-write role is required",
});

it("fails closed when the durable first-write checkpoint cannot be saved", async () => {
  vi.stubEnv("DATABASE_URL", testUrl);
  vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
  const { prisma } = await import("@/lib/db");
  const key = `qa-denied-${randomUUID()}`;
  const pg = createPostgresqlClient({ url: testUrl });
  try {
    expect(await pg.migrationCheckpoint.count()).toBe(0);
    await expect(prisma.config.create({ data: { key, value: "never-written" } })).rejects.toThrow();
    expect(await prisma.config.count({ where: { key } })).toBe(0);
    expect(await pg.migrationCheckpoint.count()).toBe(0);
  } finally {
    await prisma.$disconnect();
    await pg.$disconnect();
    vi.unstubAllEnvs();
  }
});
