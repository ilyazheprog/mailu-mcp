#!/usr/bin/env bash
# Run from the repository root with the final MCPB already in artifacts/.
set -euo pipefail
version=$(jq -er .version package.json)
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
test "$version" = "$(jq -er .version manifest.json)"
test "$version" = "$(jq -er '.["."]' .release-please-manifest.json)"
grep -Fq "export const version = \"$version\";" src/version.ts
file="mailu-mcp-$version.mcpb"
(cd artifacts && sha256sum "$file" > SHA256SUMS)
url="https://github.com/ilyazheprog/mailu-mcp/releases/download/v$version/$file"
jq --arg v "$version" --arg url "$url" --arg sha "$(cut -d' ' -f1 artifacts/SHA256SUMS)" \
  '.version=$v | .packages[0] += {identifier:$url, fileSha256:$sha}' \
  server.template.json > artifacts/server.json
