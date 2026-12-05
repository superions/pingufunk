import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  reactCompiler: true,
  outputFileTracingIncludes: { "/*": ["./generated/sqlite/**/*"] },
  experimental: {
    turbopackFileSystemCacheForBuild: true,
    agentUpgrade: false,
  },
};

export default nextConfig;
