#!/usr/bin/env bash
set -euo pipefail

remote="${1:?A public Git remote is required}"
commit="${2:?A full source commit is required}"
tag="${3:-}"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo 'A full commit ID is required' >&2; exit 1; }
[[ "$(git rev-parse --verify "${commit}^{commit}")" == "$commit" ]] || exit 1

if [[ -n "$tag" ]]; then
  [[ "$tag" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || {
    echo "Invalid SemVer release tag: ${tag}" >&2; exit 1;
  }
  remote_tag_ref="$(git ls-remote --tags "$remote" "refs/tags/${tag}" "refs/tags/${tag}^{}")"
  if [[ -n "$remote_tag_ref" ]]; then
    remote_tag_commit="$(printf '%s\n' "$remote_tag_ref" | tail -n 1 | cut -f1)"
    if [[ "$remote_tag_commit" == "$commit" ]]; then
      echo "Public release tag ${tag} already matches the tested commit"
      exit 0
    fi
    echo "Public release tag ${tag} already points to a different commit (${remote_tag_commit})" >&2
    exit 1
  fi
  git push "$remote" "refs/tags/${tag}:refs/tags/${tag}"
  exit 0
fi

remote_ref="$(git ls-remote --heads "$remote" refs/heads/main)"
remote_commit="${remote_ref%%$'\t'*}"
[[ "$remote_commit" =~ ^[0-9a-f]{40}$ ]] || { echo 'Public main is missing or ambiguous' >&2; exit 1; }
if [[ "$remote_commit" == "$commit" ]]; then
  echo 'Public main already matches the tested commit'
  exit 0
fi

# A normal push also rejects a race if public main moves after this check.
git merge-base --is-ancestor "$remote_commit" "$commit" || {
  echo 'Public main is not an ancestor of the tested commit' >&2; exit 1;
}
git push "$remote" "$commit:refs/heads/main"
