#!/usr/bin/env bash
set -euo pipefail

# Zero-rebuild GHCR publisher for verified runner (`superions/pingufunk`) and
# migrator (`superions/pingufunk-migrator`) images on `main` and SemVer tags (`vX.Y.Z`).
REF="${GITHUB_REF:-}"
SEMVER_TAG=""
MINOR_TAG=""
if [[ "$REF" == refs/heads/main ]]; then
  RELEASE_MODE="main"
elif [[ "$REF" =~ ^refs/tags/(v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*))$ ]]; then
  RELEASE_MODE="semver"
  SEMVER_TAG="${BASH_REMATCH[1]}"
  MINOR_TAG="v${BASH_REMATCH[2]}.${BASH_REMATCH[3]}"
else
  echo "Only refs/heads/main or SemVer tags (refs/tags/vX.Y.Z) can be published" >&2
  exit 1
fi

PUBLISH_REPO="${PINGUFUNK_PUBLISH_REPO:-superions/pingufunk}"
case "$PUBLISH_REPO" in
  superions/pingufunk|superions/pingufunk-migrator) ;;
  *) echo "Unsupported GHCR repository: ${PUBLISH_REPO}" >&2; exit 1 ;;
esac

[[ "${GITHUB_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || { echo 'A full source commit is required' >&2; exit 1; }
[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]] || { echo 'Checkout differs from the tested commit' >&2; exit 1; }
: "${PUBLIC_GHCR_TOKEN:?A GitHub token with write:packages is required}"

if [[ "$RELEASE_MODE" == "main" ]]; then
  node scripts/ci-verify-forgejo-main.mjs
else
  # Never publish a SemVer tag pointing to an unmerged commit outside main.
  git merge-base --is-ancestor "$GITHUB_SHA" origin/main 2>/dev/null || {
    echo "SemVer tag ${SEMVER_TAG} (${GITHUB_SHA}) is not an ancestor of origin/main" >&2
    exit 1
  }
fi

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
tagged_refs=()
cleanup() {
  rm -rf -- "$docker_config"
  local images=()
  [[ -z "$loaded_tag" ]] || images+=("$loaded_tag")
  if [[ "${#tagged_refs[@]}" -gt 0 ]]; then
    images+=("${tagged_refs[@]}")
  fi
  for image in "${images[@]}"; do
    if [[ -n "$image" ]] && [[ "$(docker image inspect "$image" --format '{{.Id}}' 2>/dev/null || :)" == "$image_id" ]]; then
      docker image rm "$image" >/dev/null || true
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

publish_immutable_tag() {
  local tag="$1"
  local ref="ghcr.io/${PUBLISH_REPO}:${tag}"
  local status=0
  local digest=""
  digest="$(node scripts/ci-ghcr-manifest.mjs "$tag" "$image_id" "$PUBLISH_REPO")" || status=$?
  if [[ "$status" == 3 ]]; then
    docker tag "$image_id" "$ref"
    tagged_refs+=("$ref")
    push_with_retry "$ref"
    digest="$(node scripts/ci-ghcr-manifest.mjs "$tag" "$image_id" "$PUBLISH_REPO")"
  elif [[ "$status" != 0 ]]; then
    exit "$status"
  fi
  printf '%s' "$digest"
}

publish_rolling_tag() {
  local tag="$1"
  local ref="ghcr.io/${PUBLISH_REPO}:${tag}"
  docker tag "$image_id" "$ref"
  tagged_refs+=("$ref")
  push_with_retry "$ref"
  node scripts/ci-ghcr-manifest.mjs "$tag" "$image_id" "$PUBLISH_REPO"
}

login_with_retry

if [[ -n "$loaded_tag" ]]; then
  docker load --input release-artifact/runner-amd64.tar
  [[ "$(docker image inspect "$loaded_tag" --format '{{.Id}}')" == "$image_id" ]] || {
    echo 'Loaded image differs from the tested image' >&2; exit 1;
  }
fi

# Source-SHA tag is always immutable: reuse the same image or fail closed.
verified_digest="$(publish_immutable_tag "sha-${GITHUB_SHA}")"

if [[ "$RELEASE_MODE" == "main" ]]; then
  # Update the floating branch tag only if both source repositories still match.
  node scripts/ci-verify-forgejo-main.mjs
  node --input-type=module <<'NODE'
const response = await fetch("https://api.github.com/repos/superions/pingufunk/commits/main", { signal: AbortSignal.timeout(15000) });
if (!response.ok || (await response.json()).sha !== process.env.GITHUB_SHA) throw Error("Public main moved since this run began");
NODE
  echo "Verified GHCR manifest (${PUBLISH_REPO}:main):"
  publish_rolling_tag main
else
  # SemVer tags are strictly immutable: refuse to move an already published vX.Y.Z tag.
  verified_digest="$(publish_immutable_tag "$SEMVER_TAG")"
  echo "Verified GHCR immutable manifest (${PUBLISH_REPO}:${SEMVER_TAG}): ${verified_digest}"
  echo "Verified GHCR rolling manifests (${PUBLISH_REPO}:${MINOR_TAG}, :latest):"
  publish_rolling_tag "$MINOR_TAG"
  publish_rolling_tag latest
fi

if [[ -n "${PINGUFUNK_PUBLISH_DIGEST_OUT:-}" ]]; then
  printf '%s\n' "$verified_digest" > "$PINGUFUNK_PUBLISH_DIGEST_OUT"
fi
