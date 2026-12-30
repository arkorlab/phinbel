#!/usr/bin/env bash
set -euo pipefail

# Test and release use the same tarball layout and checks. Run after pnpm test.
out="${RUNNER_TEMP:?}/release"
mkdir -p "$out"
version="$(jq -r .version package.json)"
file="$out/phinbel-$version.tgz"
pnpm pack --ignore-scripts --out "$file" --json > "$RUNNER_TEMP/pack.json"
tar -xOzf "$file" package/package.json > "$RUNNER_TEMP/packed.json"
jq -e --slurpfile pkg "$RUNNER_TEMP/packed.json" --arg version "$version" '
  (.files | map(.path)) as $files |
  $pkg[0] |
  .name == "phinbel" and .version == $version and .license == "MIT OR Apache-2.0" and
  (([.exports[], .bin[]] | map(ltrimstr("./"))) +
    ["dist/registry.d.ts", "dist/upwind.d.ts", "dist/upwind-loader.cjs",
     "LICENSE-APACHE", "LICENSE-MIT", "NOTICE"]) - $files == []
' "$RUNNER_TEMP/pack.json"

pnpm sbom --prod --sbom-format cyclonedx --sbom-spec-version 1.7 > "$out/sbom.cyclonedx.json"
pnpm sbom --prod --sbom-format spdx > "$out/sbom.spdx.json"
jq -e '.bomFormat == "CycloneDX" and .metadata.component.name == "phinbel" and
  (.components | length > 0)' "$out/sbom.cyclonedx.json"
jq -e '.spdxVersion == "SPDX-2.3" and (.packages | length > 1)' "$out/sbom.spdx.json"

# Rehearse first registration and trusted publishing with the same tarball.
cd "$out"
dist_tag=latest
if [[ "$version" == *-* ]]; then dist_tag=next; fi
pnpm publish "$file" --access public --ignore-scripts --tag "$dist_tag" --dry-run --no-git-checks
# A fresh offline cache keeps checks repeatable after this version is on npm.
npm publish "$file" --access public --ignore-scripts --tag "$dist_tag" --dry-run \
  --offline --cache "$(mktemp -d "$RUNNER_TEMP/npm-cache.XXXXXXXX")"
sha512sum ./*.tgz ./*.json > SHA512SUMS
sha512sum SHA512SUMS | cut -d' ' -f1 | sed 's/^/checksum=/' >> "${GITHUB_OUTPUT:?}"
