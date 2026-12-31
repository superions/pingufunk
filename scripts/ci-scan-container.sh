#!/usr/bin/env bash
set -euo pipefail

# Runs Trivy CVE vulnerability scan + CycloneDX & SPDX SBOM generation against
# one or more local Docker images without leaving temporary artifacts behind.
# Uses local `trivy` when installed, otherwise the multi-arch pinned official Trivy image.
if [[ "$#" -lt 1 ]]; then
  echo "Usage: $0 <local-image-ref> [more-image-refs...]" >&2
  exit 1
fi

TRIVY_IMAGE="${PINGUFUNK_TRIVY_IMAGE:-aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36}"
TRIVY_SEVERITY="${PINGUFUNK_TRIVY_SEVERITY:-HIGH,CRITICAL}"
TRIVY_EXIT_CODE="${PINGUFUNK_TRIVY_EXIT_CODE:-1}"
TRIVY_CACHE_DIR="${PINGUFUNK_TRIVY_CACHE_DIR:-${RUNNER_TEMP:-/tmp}/pingufunk-trivy-cache}"
mkdir -p "$TRIVY_CACHE_DIR"

SBOM_OWNED=0
if [[ -n "${PINGUFUNK_SBOM_OUT_DIR:-}" ]]; then
  SBOM_DIR="$PINGUFUNK_SBOM_OUT_DIR"
  mkdir -p "$SBOM_DIR"
else
  SBOM_DIR="$(mktemp -d "${RUNNER_TEMP:-/tmp}/pingufunk-sbom.XXXXXXXX")"
  SBOM_OWNED=1
fi

cleanup() {
  if [[ "$SBOM_OWNED" == 1 && -d "$SBOM_DIR" ]]; then
    rm -rf -- "$SBOM_DIR"
  fi
}
trap cleanup EXIT

run_trivy() {
  if command -v trivy >/dev/null 2>&1; then
    TRIVY_CACHE_DIR="$TRIVY_CACHE_DIR" trivy "$@"
  else
    local docker_gid=""
    docker_gid="$(stat -c '%g' /var/run/docker.sock 2>/dev/null || stat -f '%g' /var/run/docker.sock 2>/dev/null || true)"
    local -a user_flags=(--user "$(id -u):$(id -g)")
    if [[ -n "$docker_gid" ]]; then
      user_flags+=(--group-add "$docker_gid")
    fi
    docker run --rm \
      "${user_flags[@]}" \
      -e HOME=/tmp \
      -e TRIVY_CACHE_DIR=/trivy-cache \
      -v /var/run/docker.sock:/var/run/docker.sock:ro \
      -v "${TRIVY_CACHE_DIR}:/trivy-cache" \
      -v "${SBOM_DIR}:/sbom-out" \
      "$TRIVY_IMAGE" "$@"
  fi
}

index=0
for image_ref in "$@"; do
  index=$((index + 1))
  safe_name="$(printf '%s' "$image_ref" | tr -c 'A-Za-z0-9._-' '_')"
  cdx_host="${SBOM_DIR}/${index}-${safe_name}.cdx.json"
  spdx_host="${SBOM_DIR}/${index}-${safe_name}.spdx.json"
  if command -v trivy >/dev/null 2>&1; then
    cdx_target="$cdx_host"
    spdx_target="$spdx_host"
  else
    cdx_target="/sbom-out/${index}-${safe_name}.cdx.json"
    spdx_target="/sbom-out/${index}-${safe_name}.spdx.json"
  fi

  echo "==> Generating CycloneDX & SPDX SBOMs for ${image_ref}"
  run_trivy image --quiet --format cyclonedx --output "$cdx_target" "$image_ref"
  run_trivy image --quiet --format spdx-json --output "$spdx_target" "$image_ref"

  node - "$cdx_host" "$spdx_host" <<'NODE'
const fs = require("node:fs");
const [cdxPath, spdxPath] = process.argv.slice(2);
const cdx = JSON.parse(fs.readFileSync(cdxPath, "utf8"));
const spdx = JSON.parse(fs.readFileSync(spdxPath, "utf8"));
if (cdx.bomFormat !== "CycloneDX" || !Array.isArray(cdx.components) || cdx.components.length === 0) {
  throw new Error(`Invalid CycloneDX SBOM at ${cdxPath}`);
}
if (!spdx.spdxVersion || !Array.isArray(spdx.packages) || spdx.packages.length === 0) {
  throw new Error(`Invalid SPDX SBOM at ${spdxPath}`);
}
console.log(
  `Verified SBOMs: CycloneDX (${cdx.components.length} components), SPDX (${spdx.packages.length} packages)`
);
NODE

  echo "==> Scanning ${image_ref} for fixable ${TRIVY_SEVERITY} vulnerabilities"
  run_trivy image \
    --scanners vuln \
    --severity "$TRIVY_SEVERITY" \
    --ignore-unfixed \
    --exit-code "$TRIVY_EXIT_CODE" \
    "$image_ref"
done

echo "Trivy CVE scan and CycloneDX/SPDX SBOM verification passed for $# image(s)"
