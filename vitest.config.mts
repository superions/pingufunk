import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

import { findIsolatedSpecFiles } from "./scripts/test/vitest-isolation-partition.mjs";

const rootDir = fileURLToPath(new URL(".", import.meta.url));
const unitIsolatedFiles = findIsolatedSpecFiles(rootDir, ["src"]);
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
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["**/*.test.{ts,tsx}", "src/components/ui/**", "src/types/**", "src/app/layout.tsx"],
      thresholds: {
        statements: 69,
        branches: 61,
        functions: 67,
        lines: 72,
        "src/lib/**": { lines: 79, branches: 70 },
        "src/metadata/**": { lines: 56, branches: 46 },
        "src/inventory/**": { lines: 76, branches: 61 },
        "src/catalogue/**": { lines: 64, branches: 50 },
        "src/sources/**": { lines: 78, branches: 68 },
        "src/matching/**": { lines: 70, branches: 61 },
        "src/orchestration/**": { lines: 71, branches: 57 },
        "src/protocol/**": { lines: 75, branches: 68 },
        "src/downloads/**": { lines: 78, branches: 68 },
        "src/transports/**": { lines: 82, branches: 73 },
        "src/server/**": { lines: 76, branches: 63 },
        "src/app/api/**": { lines: 78, branches: 72 },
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
