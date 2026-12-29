#!/usr/bin/env bash
set -euo pipefail

# Exercise the release gate offline, with a local Git remote and disposable signers.
verify="$(cd "$(dirname "$0")" && pwd)/verify-release.sh"
tmp="$(mktemp -d)"
cd "$tmp"
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR
export GNUPGHOME="$tmp/keys" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export RUNNER_TEMP="$tmp" GITHUB_OUTPUT="$tmp/output" DRY_RUN=false
mkdir -m 700 "$GNUPGHOME"
trap 'gpgconf --kill gpg-agent >/dev/null 2>&1 || true; rm -rf -- "$tmp"' EXIT
for signer in release other; do
  gpg --batch --quiet --passphrase '' --quick-generate-key "$signer <${signer}@example.org>" ed25519 sign 1d
done

git init -q --object-format=sha256 -b main origin
cd origin
git config user.name 'Release Test'
git config user.email release@example.org
git config user.signingkey release@example.org
mkdir .github
gpg --armor --export release@example.org > .github/release-signers.asc

manifest() {
  printf '{"name":"phinbel","version":"%s","repository":{"url":"git+https://github.com/arkorlab/phinbel.git"}}\n' "$1" > package.json
  git add package.json .github/release-signers.asc
  git commit -qm "$1"
}

manifest 1.0.0
git tag -sm stable v1.0.0
git tag -sm mismatch v1.0.1
manifest 1.1.0-rc.1
git tag -sm prerelease v1.1.0-rc.1
manifest 1.1.0
git tag -m unsigned v1.1.0
manifest 1.1.1
git tag v1.1.1
manifest 1.1.2
git tag -u other@example.org -m untrusted v1.1.2
manifest 1.1.3
git tag -sm renamed v9.9.9
git update-ref refs/tags/v1.1.3 "$(git rev-parse refs/tags/v9.9.9)"
manifest 1.1.4+meta
git tag -sm metadata v1.1.4+meta
git switch -qc feature
manifest 2.0.0
git tag -sm divergent v2.0.0
git switch -q main

git clone -q --no-tags "file://$tmp/origin" "$tmp/policy"
cd "$tmp/policy"
check() {
  local expected="$1" commit object
  export TAG="$2"
  commit="$(git -C ../origin rev-parse "refs/tags/$TAG^{commit}")"
  object="$(git -C ../origin rev-parse "refs/tags/$TAG")"
  export GITHUB_REF="${3:-refs/tags/$TAG}" GITHUB_SHA="${4:-$commit}"
  git checkout -q main
  : > "$GITHUB_OUTPUT"
  if bash "$verify" > "$tmp/log" 2>&1; then
    if [[ "$expected" == accept ]] &&
        grep -Fxq "commit=$commit" "$GITHUB_OUTPUT" && grep -Fxq "tag-object=$object" "$GITHUB_OUTPUT"; then
      return
    fi
  elif [[ "$expected" == reject ]]; then
    return
  fi
  cat "$tmp/log" >&2
  echo "Expected to $expected $TAG for $GITHUB_REF at $GITHUB_SHA" >&2
  exit 1
}

check accept v1.0.0
check accept v1.1.0-rc.1
check reject v1.0.0 refs/heads/main
check reject v1.0.0 refs/tags/v1.0.0 "$(git rev-parse main)"
DRY_RUN=true check accept v1.0.0 refs/heads/main "$(git rev-parse main)"
for tag in v1.0.1 v1.1.0 v1.1.1 v1.1.2 v1.1.3 v1.1.4+meta v2.0.0; do
  check reject "$tag"
done
