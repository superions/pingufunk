import type { NextConfig } from "next";

const SECURITY_HEADERS = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
];

const nextConfig: NextConfig = {
  output: "standalone",
  reactCompiler: true,
  serverExternalPackages: [
    "better-sqlite3",
    "pg",
    "@prisma/adapter-better-sqlite3",
    "@prisma/adapter-pg",
  ],
  outputFileTracingIncludes: {
    "/*": ["./generated/sqlite/**/*", "./generated/postgresql/**/*"],
  },
  outputFileTracingExcludes: {
    "*": [
      "src/**",
      "downloads/**",
      "coverage/**",
      "tests/**",
      "test-matrix/**",
      "docs/**",
      "todo/**",
      "artwork/**",
      "assets/**",
      "docker/**",
      "output/**",
      ".git/**",
      ".yarn/**",
      "*.md",
      "*.tsbuildinfo",
      "yarn.lock",
      "knip.json",
      "vitest.config.mts",
      "Dockerfile*",
      "docker-compose*.yml",
    ],
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: SECURITY_HEADERS,
      },
    ];
  },
  experimental: {
    turbopackFileSystemCacheForBuild: true,
    agentUpgrade: false,
  },
};

export default nextConfig;
