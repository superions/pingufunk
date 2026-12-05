export type TestBackend = "sqlite" | "postgresql";

/**
 * Resolve which database backend(s) a dual-backend integration test executes.
 *
 * - Project `integration-sqlite` sets PINGUFUNK_TEST_BACKEND=sqlite -> ["sqlite"]
 * - Project `integration-postgresql` sets PINGUFUNK_TEST_BACKEND=postgresql -> ["postgresql"]
 * - Explicit direct invocations without PINGUFUNK_TEST_BACKEND fall back to
 *   ["sqlite", "postgresql"] when PINGUFUNK_REQUIRE_PG_TESTS=1, else ["sqlite"].
 */
export function selectedTestBackends(): readonly TestBackend[] {
  const explicit = process.env.PINGUFUNK_TEST_BACKEND;
  if (explicit === "sqlite") return ["sqlite"];
  if (explicit === "postgresql") return ["postgresql"];
  if (explicit === "both") return ["sqlite", "postgresql"];
  if (process.env.PINGUFUNK_REQUIRE_PG_TESTS === "1") return ["sqlite", "postgresql"];
  return ["sqlite"];
}
