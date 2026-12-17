#!/usr/bin/env bash
# Requires the mcpb CLI on PATH. The staging tree is created from an allowlist.
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(node -p "require('./package.json').version")
test "$version" = "$(node -p "require('./manifest.json').version")"
npm ci --ignore-scripts --no-audit --no-fund
npm run manifest
mcpb validate manifest.json
mkdir -p artifacts
output="$PWD/artifacts/mailu-mcp-$version.mcpb"
test ! -e "$output"
npm sbom --omit=dev --sbom-format=cyclonedx > artifacts/sbom.cdx.json
jq -e --arg version "$version" '.bomFormat=="CycloneDX" and .metadata.component.version==$version and (.components | length > 0)' artifacts/sbom.cdx.json
stage=$(mktemp -d)
mkdir -p "$stage/dist/src" "$stage/python" "$stage/migrations"
cp manifest.json package.json package-lock.json LICENSE SECURITY.md "$stage/"
cp python/imap_worker.py "$stage/python/"
cp migrations/001_initial.sql "$stage/migrations/"
for source in src/*.ts; do
  cp "dist/${source%.ts}.js" "$stage/dist/src/"
done
(
  cd "$stage"
  npm ci --omit=dev --ignore-scripts --no-audit --no-fund
  mcpb pack . "$output"
)
bash scripts/metadata.sh
cat artifacts/SHA256SUMS
