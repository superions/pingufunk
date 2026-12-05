import type { NextConfig } from "next";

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
  experimental: {
    turbopackFileSystemCacheForBuild: true,
    agentUpgrade: false,
  },
};

export default nextConfig;
