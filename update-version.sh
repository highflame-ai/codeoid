#!/usr/bin/env bash
set -euo pipefail

VERSION=""

usage() {
  echo "Usage: $0 -v <version>"
  echo "Example: $0 -v v1.2.3"
}

while getopts ":v:h" opt; do
  case "$opt" in
    v)
      VERSION="$OPTARG"
      ;;
    h)
      usage
      exit 0
      ;;
    :)
      echo "Error: Option -$OPTARG requires an argument." >&2
      usage
      exit 1
      ;;
    \?)
      echo "Error: Invalid option -$OPTARG" >&2
      usage
      exit 1
      ;;
  esac
done

if [[ -z "$VERSION" ]]; then
  echo "Error: Version is required." >&2
  usage
  exit 1
fi

# Remove the optional v prefix.
VERSION="${VERSION#v}"

# Validate the version format.
if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$ ]]; then
  echo "Error: Invalid version format: $VERSION" >&2
  echo "Expected a semantic version, e.g. 1.2.3 or v1.2.3." >&2
  exit 1
fi

echo "Releasing version: $VERSION"

# Ensure jq and all target files exist before making changes.
if ! command -v jq >/dev/null 2>&1; then
  echo "Error: jq is required but was not found." >&2
  exit 1
fi

FILES=(
  "package.json"
  "packages/protocol/package.json"
  "packages/core/package.json"
)

for file in "${FILES[@]}"; do
  if [[ ! -f "$file" ]]; then
    echo "Error: Expected $file to exist; aborting." >&2
    exit 1
  fi

  if ! jq -e 'type == "object"' "$file" >/dev/null; then
    echo "Error: $file is not a valid JSON object; aborting." >&2
    exit 1
  fi
done

# Update package versions with codeoid's own script: it also moves the CLI's
# `^` ranges on core and protocol and core's peer range on protocol. Bumping
# only the three `version` fields leaves those behind: `check:versions` refuses
# that (it runs below, so a bad bump fails here, before any tag), and on a minor
# or major bump in 0.x so does the frozen install (what broke v0.5.0).
if ! command -v bun >/dev/null 2>&1; then
  echo "Error: bun is required but was not found." >&2
  exit 1
fi
bun run version:set "$VERSION"

# Refresh both lockfiles, which the release commit carries (RELEASE_ASSETS).
# Bun 1.3 (.bun-version) doesn't refresh the workspace versions they record,
# so they don't change there; Bun 1.4 does. Either way they pass the frozen
# install. A developer on Bun 1.4 may see them change on a plain `bun install`
# after a release made on 1.3.
bun install
(cd web && bun install)
bun run check:versions "v$VERSION"

for file in "${FILES[@]}"; do
  echo "Updated $file:"
  grep '"version"' "$file"
done

echo "Successfully updated all package versions, ranges and lockfiles to $VERSION."