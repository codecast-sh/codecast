#!/bin/bash
# Upload the signed imsg a build made (imsg-release.ts build) to R2 at its
# content-addressed key, imsg/<sha256>/imsg, served at
# https://dl.codecast.sh/imsg/<sha256>/imsg. (ct-106059)
#
# The key is the hash, so an existing object already holds these bytes and is
# never overwritten. Uploading before a release is finalized is safe: no CLI
# points at the object until a published release bakes its hash in.
#
# usage: imsg-upload.sh <binaries-dir>   (needs R2_BUCKET, R2_ENDPOINT and AWS credentials; uploads with
# r2-put.ts, Bun's S3 client, so no aws CLI is needed)
set -euo pipefail

dir="${1:?usage: imsg-upload.sh <binaries-dir>}"
: "${R2_BUCKET:?Set R2_BUCKET}"
: "${R2_ENDPOINT:?Set R2_ENDPOINT}"

if [[ ! -f "$dir/imsg.json" ]]; then
  echo "!!! no imsg in $dir: this release cannot turn Messages on" >&2
  exit 0
fi
sha=$(jq -r '.sha256' "$dir/imsg.json")
size=$(jq -r '.size' "$dir/imsg.json")
[[ "$sha" =~ ^[0-9a-f]{64}$ ]] || { echo "imsg.json has no sha256" >&2; exit 1; }
actual=$(shasum -a 256 "$dir/imsg" | awk '{print $1}')
[[ "$actual" == "$sha" ]] || { echo "imsg has sha256 $actual, imsg.json names $sha" >&2; exit 1; }

key="imsg/$sha/imsg"
bun "$(dirname "$0")/r2-put.ts" "$R2_BUCKET" "$key=$dir/imsg" --if-absent | sed 's/^/imsg: /'
echo "imsg: https://dl.codecast.sh/$key"

# Index it by the source commit it was built from (imsg.source), so the next
# release from the same commit takes these signed bytes instead of signing a
# new copy with a new hash (imsg-release.ts reuseImsgRelease).
if [[ -f "$dir/imsg.source" ]]; then
  source_commit=$(tr -d '[:space:]' < "$dir/imsg.source")
  [[ "$source_commit" =~ ^[0-9a-f]{40}$ ]] || { echo "imsg.source is not a commit: $source_commit" >&2; exit 1; }
  index=$(mktemp)
  jq -c '{version, sha256, size}' "$dir/imsg.json" > "$index"
  bun "$(dirname "$0")/r2-put.ts" "$R2_BUCKET" "imsg/source/$source_commit.json=$index" | sed 's/^/imsg: /'
  rm -f "$index"
fi
