import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

import { findIsolatedSpecFiles } from "./scripts/test/vitest-isolation-partition.mjs";

const rootDir = fileURLToPath(new URL(".", import.meta.url));
const unitIsolatedFiles = findIsolatedSpecFiles(rootDir, ["src"]);
const pgCoverageMode = process.env.PINGUFUNK_PG_COVERAGE === "1";
const commonExcludes = [
  "**/node_modules/**",
  "**/.next/**",
  "**/generated/**",
  "**/dist/**",
  "**/output/**",
];

export default defineConfig({
  root: rootDir,
  resolve: {
    alias: {
      "@": resolve(rootDir, "src"),
    },
  },
  test: {
    globals: true,
    environment: "node",
    clearMocks: true,
    fsModuleCache: true,
    env: {
      PINGUFUNK_WRITES_ENABLED: "1",
    },
    coverage: pgCoverageMode
      ? {
          provider: "v8",
          reporter: ["text"],
          include: [
            "src/catalogue/store-pg.ts",
            "src/catalogue/store-pg-query.ts",
            "src/lib/db.ts",
            "src/server/worker-lease.ts",
          ],
          exclude: ["**/*.test.{ts,tsx}"],
          thresholds: {
            lines: 78,
            branches: 62,
            "src/catalogue/store-pg.ts": { lines: 86, branches: 78 },
            "src/catalogue/store-pg-query.ts": { lines: 86, branches: 64 },
            "src/lib/db.ts": { lines: 72, branches: 62 },
            "src/server/worker-lease.ts": { lines: 70, branches: 47 },
          },
        }
      : {
          provider: "v8",
          reporter: ["text", "html"],
          include: ["src/**/*.{ts,tsx}"],
          exclude: [
            "**/*.test.{ts,tsx}",
            "src/components/ui/**",
            "src/types/**",
            "src/app/**/layout.tsx",
          ],
          thresholds: {
            statements: 74,
            branches: 65,
            functions: 72,
            lines: 77,
            "src/proxy.ts": { lines: 84, branches: 75 },
            "src/lib/**": { lines: 82, branches: 72 },
            "src/metadata/**": { lines: 76, branches: 62 },
            "src/inventory/**": { lines: 78, branches: 65 },
            "src/catalogue/**": { lines: 65, branches: 52 },
            "src/sources/**": { lines: 80, branches: 68 },
            "src/matching/**": { lines: 75, branches: 65 },
            "src/orchestration/**": { lines: 74, branches: 58 },
            "src/protocol/**": { lines: 80, branches: 74 },
            "src/downloads/**": { lines: 80, branches: 68 },
            "src/transports/**": { lines: 80, branches: 72 },
            "src/server/**": { lines: 78, branches: 64 },
            "src/app/api/**": { lines: 78, branches: 72 },
            "src/app/**/*.tsx": { lines: 60, branches: 50 },
            "src/components/**": { lines: 55, branches: 48 },
            "src/hooks/**": { lines: 72, branches: 54 },
            "src/contexts/**": { lines: 80, branches: 52 },
          },
        },
    projects: [
      {
        extends: true,
        test: {
          name: "unit-shared",
          pool: "threads",
          isolate: false,
          testTimeout: 5_000,
          include: ["src/**/*.test.ts"],
          exclude: [...commonExcludes, ...unitIsolatedFiles],
        },
      },
      ...(unitIsolatedFiles.length > 0
        ? [
            {
              extends: true,
              test: {
                name: "unit-isolated",
                pool: "threads",
                isolate: true,
                testTimeout: 10_000,
                include: unitIsolatedFiles,
                exclude: commonExcludes,
              },
            },
          ]
        : []),
      {
        extends: true,
        test: {
          name: "unit-ui",
          environment: "happy-dom",
          pool: "threads",
          isolate: true,
          testTimeout: 10_000,
          include: ["src/**/*.test.tsx"],
          exclude: commonExcludes,
        },
      },
      {
        extends: true,
        test: {
          name: "integration-sqlite",
          pool: "forks",
          isolate: true,
          testTimeout: 30_000,
          env: {
            DATABASE_PROVIDER: "sqlite",
            PINGUFUNK_TEST_BACKEND: "sqlite",
            PINGUFUNK_WRITES_ENABLED: "1",
          },
          include: ["tests/integration/**/*.test.ts"],
          exclude: [...commonExcludes, "tests/integration/postgresql-*.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "integration-postgresql",
          pool: "forks",
          isolate: true,
          testTimeout: 30_000,
          env: {
            DATABASE_PROVIDER: "postgresql",
            PINGUFUNK_TEST_BACKEND: "postgresql",
            PINGUFUNK_WRITES_ENABLED: "1",
          },
          include: ["tests/integration/**/*.test.ts"],
          exclude: [...commonExcludes, "tests/integration/sqlite-runtime.test.ts"],
        },
      },
    ],
  },
});
