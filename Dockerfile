# Keep Node runtime and media-tools builder pinned to the same Alpine minor
# release via multi-arch OCI index digests so the compiled ffmpeg APK links
# against an identical musl/OpenSSL ABI across linux/amd64 and linux/arm64.
ARG NODE_BASE_IMAGE=node:26-alpine3.25@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
ARG ALPINE_BASE_IMAGE=alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e

# Stage 1: Dependencies
FROM ${NODE_BASE_IMAGE} AS deps
WORKDIR /app

# Install dependencies needed for native modules
RUN apk add --no-cache libc6-compat

# Copy package files, pinned Yarn release and prisma schema (needed for postinstall)
COPY package.json yarn.lock .yarnrc.yml prisma.config.ts ./
COPY .yarn/releases ./.yarn/releases
COPY prisma ./prisma
COPY scripts/generate-database-clients.mjs ./scripts/
RUN --mount=type=cache,id=pingufunk-yarn-cache,target=/usr/local/share/.cache/yarn,sharing=locked \
    YARN_CACHE_FOLDER=/usr/local/share/.cache/yarn \
    node .yarn/releases/yarn-4.19.0.cjs install --immutable

# Build only the media CLI's required external libraries. Keep an actual APK
# receipt for vulnerability/package coverage; the build key never leaves here.
FROM ${ALPINE_BASE_IMAGE} AS media-tools
RUN apk add --no-cache alpine-sdk openssl-dev x264-dev dav1d-dev zlib-dev nasm
COPY docker/media-tools/APKBUILD /build/media-tools/APKBUILD
WORKDIR /build/media-tools
RUN abuild-keygen -a -n \
    && mkdir -p /media-package-keys \
    && (cp /root/.config/abuild/*.rsa.pub /etc/apk/keys/ 2>/dev/null || cp /root/.abuild/*.rsa.pub /etc/apk/keys/) \
    && REPODEST=/packages abuild -F -r \
    && cp /packages/build/$(apk --print-arch)/ffmpeg-9.1-r0.apk /ffmpeg.apk \
    && (cp /root/.config/abuild/*.rsa.pub /media-package-keys/ 2>/dev/null || cp /root/.abuild/*.rsa.pub /media-package-keys/)

# Explicit one-shot migration runner, built from the same schema and pinned CLI.
# This target is never part of a normal application container startup.
FROM deps AS migrator
COPY scripts/postgresql-transport.mjs scripts/create-prisma-client.mjs ./scripts/
COPY scripts/resolve-database-url.mjs scripts/database-config.mjs scripts/database-migrate.mjs scripts/load-database-environment.mjs scripts/sqlite-schema.mjs scripts/check-sqlite-schema.mjs scripts/check-postgresql-schema.mjs scripts/sqlite-baseline.mjs scripts/migrate-entrypoint.sh scripts/postgresql-preflight.mjs scripts/postgresql-snapshot.mjs scripts/postgresql-row-transform.mjs scripts/postgresql-import.mjs scripts/postgresql-prepare.mjs scripts/postgresql-verify.mjs scripts/postgresql-run-manifest.mjs scripts/postgresql-migration-cli.mjs ./scripts/
RUN apk upgrade --no-cache && apk add --no-cache su-exec && chmod +x ./scripts/migrate-entrypoint.sh \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn* /app/.yarn \
    && rm -rf /app/node_modules/@oxlint-tsgolint /app/node_modules/@oxlint /app/node_modules/oxlint /app/node_modules/oxlint-tsgolint \
              /app/node_modules/@typescript /app/node_modules/typescript /app/node_modules/node-gyp /app/node_modules/tar /app/node_modules/prebuild-install \
              /app/node_modules/vitest /app/node_modules/@vitest /app/node_modules/vite /app/node_modules/happy-dom /app/node_modules/knip \
              /app/node_modules/prettier /app/node_modules/@tailwindcss /app/node_modules/tailwindcss /app/node_modules/next \
              /app/node_modules/husky /app/node_modules/lint-staged /app/node_modules/@testing-library /app/node_modules/@playwright /app/node_modules/playwright-core /app/node_modules/playwright \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/yarn /usr/local/bin/corepack
# The one-shot migrator invokes the locked Prisma CLI through node, not global npm/yarn.
ENTRYPOINT ["/app/scripts/migrate-entrypoint.sh"]
CMD ["node", "/app/scripts/database-migrate.mjs"]

# Stage 2: Builder — inherit /app/node_modules and /app/generated directly from deps
# instead of duplicating ~970 MB across overlayfs stages.
FROM deps AS builder
COPY . .

# Build the application
ENV NEXT_TELEMETRY_DISABLED=1
RUN --mount=type=cache,id=pingufunk-next-cache,target=/app/.next/cache,sharing=locked \
    node node_modules/next/dist/bin/next build

# Move standalone files to fixed location
# Handle both cases: files directly in standalone/ OR in a subdirectory
RUN mkdir -p /app/standalone-out && \
    if [ -f /app/.next/standalone/server.js ]; then \
      echo "Files directly in standalone/" && \
      cd /app/.next/standalone && tar cf - . | tar xf - -C /app/standalone-out/; \
    else \
      echo "Files in subdirectory" && \
      cd /app/.next/standalone/*/ && tar cf - . | tar xf - -C /app/standalone-out/; \
    fi && \
    rm -rf /app/standalone-out/src /app/standalone-out/tests /app/standalone-out/docker /app/standalone-out/downloads && \
    ls -la /app/standalone-out/

# Stage 3: Runner
FROM ${NODE_BASE_IMAGE} AS runner
WORKDIR /app

# Installation belongs to the build stages; the server never invokes package managers.
# Exclude the base image's independent package-manager dependency tree at runtime.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn* \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/yarn /usr/local/bin/corepack

# Install the build-owned media package and minimal runtime tools.
# Deliberately excludes `shadow` (setuid binaries) and `tar`; entrypoint drops
# privileges via numeric `su-exec "$PUID:$PGID"` without writing `/etc/passwd`.
# Note: yt-dlp standalone binary includes bundled Python, no separate install needed.
COPY --from=media-tools /ffmpeg.apk /tmp/ffmpeg.apk
COPY --from=media-tools /media-package-keys /tmp/media-package-keys
RUN cp /etc/apk/keys/* /tmp/media-package-keys/ \
    && apk upgrade --no-cache \
    && apk add --no-cache --keys-dir /tmp/media-package-keys \
    xz \
    curl \
    su-exec \
    /tmp/ffmpeg.apk \
    && rm /tmp/ffmpeg.apk \
    && rm -r /tmp/media-package-keys \
    && rm -rf /var/cache/apk/*

COPY src/lib/ytdlp-release.json /tmp/ytdlp-release.json

# Select the standalone musl binary for the image's architecture.
RUN case "$(apk --print-arch)" in \
        x86_64) asset=yt-dlp_musllinux ;; \
        aarch64) asset=yt-dlp_musllinux_aarch64 ;; \
        *) echo "Unsupported yt-dlp architecture" >&2; exit 1 ;; \
    esac \
    && version=$(node -p 'require("/tmp/ytdlp-release.json").version') \
    && checksum=$(node -p 'require("/tmp/ytdlp-release.json").sha256[process.argv[1]]' "$asset") \
    && curl -fL "https://github.com/yt-dlp/yt-dlp/releases/download/${version}/${asset}" -o /usr/local/bin/yt-dlp \
    && echo "$checksum  /usr/local/bin/yt-dlp" | sha256sum -c - \
    && chmod +x /usr/local/bin/yt-dlp \
    && rm -f /tmp/ytdlp-release.json

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV HOME=/tmp
ENV TMPDIR=/tmp

# Create non-root user
RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

# Copy public folder
COPY --from=builder /app/public ./public

# Copy standalone build
COPY --from=builder /app/standalone-out/ ./
COPY --from=builder /app/.next/static ./.next/static

# Copy generated Prisma 7 clients and runtime-only Prisma driver packages (no Rust query engines).
# Optional opt-in startup auto-migrations run via scripts/database-auto-migrate.mjs without Prisma CLI.
COPY --from=builder /app/prisma/migrations ./prisma/migrations
COPY --from=builder /app/prisma/legacy/sqlite ./prisma/legacy/sqlite
COPY --from=builder /app/generated ./generated
COPY --from=builder /app/node_modules/@prisma/client ./node_modules/@prisma/client
COPY --from=builder /app/node_modules/@prisma/client-runtime-utils ./node_modules/@prisma/client-runtime-utils
COPY --from=builder /app/node_modules/@prisma/adapter-pg ./node_modules/@prisma/adapter-pg
COPY --from=builder /app/node_modules/@prisma/adapter-better-sqlite3 ./node_modules/@prisma/adapter-better-sqlite3
COPY --from=builder /app/node_modules/@prisma/driver-adapter-utils ./node_modules/@prisma/driver-adapter-utils
COPY --from=builder /app/node_modules/@prisma/debug ./node_modules/@prisma/debug
COPY scripts/resolve-database-url.mjs scripts/database-config.mjs scripts/create-prisma-client.mjs scripts/database-auto-migrate.mjs scripts/check-database-schema.mjs scripts/check-sqlite-schema.mjs scripts/sqlite-schema.mjs scripts/check-postgresql-schema.mjs scripts/download-directories.mjs ./scripts/

# Create directories for data and downloads
# Symlink system FFmpeg and yt-dlp so the app finds them at expected locations
RUN mkdir -p /app/prisma/data /app/ffmpeg /app/ytdlp \
    && ln -s /usr/bin/ffmpeg /app/ffmpeg/ffmpeg \
    && ln -s /usr/bin/ffprobe /app/ffmpeg/ffprobe \
    && ln -s /usr/local/bin/yt-dlp /app/ytdlp/yt-dlp \
    && chown -R nextjs:nodejs /app

# Copy entrypoint script
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# Expose port
EXPOSE 6767

# Environment variables
ENV PORT=6767
ENV HOSTNAME="0.0.0.0"

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 \
    CMD curl --fail --silent --max-time 8 http://localhost:6767/api/health?mode=ready >/dev/null || exit 1

# Start the application with entrypoint for PUID/PGID support
ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "server.js"]
