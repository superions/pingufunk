#!/usr/bin/env bash
set -euo pipefail

[[ "${GITHUB_REF:-}" == refs/heads/main ]] || { echo 'Only main can be published' >&2; exit 1; }
[[ "${GITHUB_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || { echo 'A full source commit is required' >&2; exit 1; }
[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]] || { echo 'Checkout differs from the tested commit' >&2; exit 1; }
: "${PUBLIC_GHCR_TOKEN:?A GitHub token with write:packages is required}"
node scripts/ci-verify-forgejo-main.mjs

local_image="${PINGUFUNK_PUBLISH_LOCAL_IMAGE:-}"
loaded_tag=""
if [[ -n "$local_image" ]]; then
  image_id="$(docker image inspect "$local_image" --format '{{json .}}' | node --input-type=module -e '
import { readFileSync } from "node:fs";
const inspected = JSON.parse(readFileSync(0, "utf8"));
if (
  inspected.Config?.Labels?.["org.opencontainers.image.revision"] !== process.env.GITHUB_SHA ||
  inspected.Os !== "linux" ||
  inspected.Architecture !== "amd64" ||
  !/^sha256:[0-9a-f]{64}$/.test(inspected.Id ?? "")
) {
  throw Error("The local tested image identity does not match this run");
}
if (process.env.PINGUFUNK_PUBLISH_IMAGE_ID && inspected.Id !== process.env.PINGUFUNK_PUBLISH_IMAGE_ID) {
  throw Error("The local tested image ID changed since verification");
}
console.log(inspected.Id);
')"
else
  sha256sum -c release-artifact/archive.sha256
  image_id="$(node --input-type=module <<'NODE'
import { readFileSync } from "node:fs";
const identity = JSON.parse(readFileSync("release-artifact/image-identity.json", "utf8"));
if (identity.revision !== process.env.GITHUB_SHA || identity.os !== "linux" || identity.architecture !== "amd64" || !/^sha256:[0-9a-f]{64}$/.test(identity.id)) {
  throw Error("The retained image identity does not match this run");
}
console.log(identity.id);
NODE
)"
  loaded_tag="pingufunk-ci-export:${GITHUB_SHA}-${GITHUB_RUN_ID}"
fi

umask 077
docker_config="$(mktemp -d "${RUNNER_TEMP:?}/pingufunk-ghcr.XXXXXXXX")"
export DOCKER_CONFIG="$docker_config"
sha_ref="ghcr.io/superions/pingufunk:sha-${GITHUB_SHA}"
main_ref="ghcr.io/superions/pingufunk:main"
tagged_sha=0
tagged_main=0
cleanup() {
  rm -rf -- "$docker_config"
  local images=()
  [[ -z "$loaded_tag" ]] || images+=("$loaded_tag")
  [[ "$tagged_sha" != 1 ]] || images+=("$sha_ref")
  [[ "$tagged_main" != 1 ]] || images+=("$main_ref")
  for image in "${images[@]}"; do
    if [[ -n "$image" ]] && [[ "$(docker image inspect "$image" --format '{{.Id}}' 2>/dev/null || :)" == "$image_id" ]]; then
      docker image rm "$image"
    fi
  done
}
trap cleanup EXIT
# Bound transient registry DNS/network blips during login and layer push.
login_with_retry() {
  local attempt=1
  local max_attempts=3
  until printf '%s' "$PUBLIC_GHCR_TOKEN" | docker login ghcr.io --username superions --password-stdin >/dev/null; do
    if (( attempt >= max_attempts )); then
      echo "GHCR login failed after ${max_attempts} attempts" >&2
      return 1
    fi
    echo "GHCR login failed (attempt ${attempt}/${max_attempts}); retrying in 3s..." >&2
    sleep 3
    attempt=$((attempt + 1))
  done
}

push_with_retry() {
  local ref="$1"
  local attempt=1
  local max_attempts=3
  until docker push "$ref"; do
    if (( attempt >= max_attempts )); then
      echo "docker push ${ref} failed after ${max_attempts} attempts" >&2
      return 1
    fi
    echo "docker push ${ref} failed (attempt ${attempt}/${max_attempts}); retrying in 3s..." >&2
    sleep 3
    attempt=$((attempt + 1))
  done
}

login_with_retry

if [[ -n "$loaded_tag" ]]; then
  docker load --input release-artifact/runner-amd64.tar
  [[ "$(docker image inspect "$loaded_tag" --format '{{.Id}}')" == "$image_id" ]] || {
    echo 'Loaded image differs from the tested image' >&2; exit 1;
  }
fi

# A source-SHA tag is immutable: reuse the same image or fail closed.
sha_tag="sha-${GITHUB_SHA}"
status=0
node scripts/ci-ghcr-manifest.mjs "$sha_tag" "$image_id" || status=$?
if [[ "$status" == 3 ]]; then
  docker tag "$image_id" "$sha_ref"
  tagged_sha=1
  push_with_retry "$sha_ref"
  node scripts/ci-ghcr-manifest.mjs "$sha_tag" "$image_id"
elif [[ "$status" != 0 ]]; then
  exit "$status"
fi

# Update the floating branch tag only if both source repositories still match.
node scripts/ci-verify-forgejo-main.mjs
node --input-type=module <<'NODE'
const response = await fetch("https://api.github.com/repos/superions/pingufunk/commits/main", { signal: AbortSignal.timeout(15000) });
if (!response.ok || (await response.json()).sha !== process.env.GITHUB_SHA) throw Error("Public main moved since this run began");
NODE
docker tag "$image_id" "$main_ref"
tagged_main=1
push_with_retry "$main_ref"
echo 'Verified GHCR manifest:'
node scripts/ci-ghcr-manifest.mjs main "$image_id"
