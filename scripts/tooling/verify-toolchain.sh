#!/usr/bin/env bash
# Verifies and prepares the Node.js 26 LTS and Yarn 4.19.0 toolchain for local
# development and Forgejo CI jobs.

set -euo pipefail

NODE_MAJOR="${NODE_MAJOR:-26}"
YARN_VERSION="${YARN_VERSION:-4.19.0}"

command -v node >/dev/null || {
  echo "verify-toolchain: node is not installed or not in PATH" >&2
  exit 1
}

node_major="$(node -p "process.versions.node.split('.')[0]")"
if [ "$node_major" != "$NODE_MAJOR" ]; then
  echo "verify-toolchain: expected Node ${NODE_MAJOR}.x, found $(node --version)" >&2
  exit 1
fi

if command -v corepack >/dev/null; then
  if [ "${PINGUFUNK_SKIP_COREPACK_ENABLE:-0}" != "1" ]; then
    yarn_bin="$(command -v yarn 2>/dev/null || true)"
    yarn_target=""
    if [ -n "$yarn_bin" ]; then
      yarn_target="$(readlink -f "$yarn_bin" 2>/dev/null || true)"
    fi
    if [ -z "$yarn_bin" ] || [[ "$yarn_target" != *corepack* ]]; then
      corepack enable
    fi
  fi
  corepack prepare "yarn@${YARN_VERSION}" --activate >/dev/null 2>&1 || corepack prepare "yarn@${YARN_VERSION}" --activate
fi

command -v yarn >/dev/null || {
  echo "verify-toolchain: yarn is not available after corepack preparation" >&2
  exit 1
}

actual_yarn_version="$(yarn --version)"
if [ "$actual_yarn_version" != "$YARN_VERSION" ]; then
  echo "verify-toolchain: expected Yarn ${YARN_VERSION}, found ${actual_yarn_version}" >&2
  exit 1
fi

# SWC validates every cache ancestor. A shared ~/.cache may be group-writable on
# Linux CI runners; use a private sibling without touching other caches.
if [ "$(uname -s)" = Linux ] && [ -n "${GITHUB_ENV:-}" ]; then
  swc_native_cache="${SWC_NATIVE_BINDING_CACHE:-${HOME}/.pingufunk-swc-native-cache}"
  mkdir -p "$swc_native_cache"
  chmod 700 "$swc_native_cache"
  printf 'SWC_NATIVE_BINDING_CACHE=%s\n' "$swc_native_cache" >>"$GITHUB_ENV"
fi

echo "Node: $(node --version)"
echo "Yarn: ${actual_yarn_version}"
