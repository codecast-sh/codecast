#!/bin/bash
# Upload the signed imsg a build made (imsg-release.ts build) to R2 at its
# content-addressed key, imsg/<sha256>/imsg, served at
# https://dl.codecast.sh/imsg/<sha256>/imsg. (ct-106059)
#
# The key is the hash, so an existing object already holds these bytes and is
# never overwritten. Uploading before a release is finalized is safe: no CLI
# points at the object until a published release bakes its hash in.
#
# usage: imsg-upload.sh <binaries-dir>   (needs R2_BUCKET, R2_ENDPOINT and AWS credentials)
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
head_err=$(mktemp)
trap 'rm -f "$head_err"' EXIT
if metadata=$(aws s3api head-object --bucket "$R2_BUCKET" --key "$key" --endpoint-url "$R2_ENDPOINT" 2>"$head_err"); then
  existing=$(jq -r '.ContentLength' <<<"$metadata")
  if [[ "$existing" != "$size" ]]; then
    echo "$key already exists with $existing bytes, expected $size; refusing to overwrite it" >&2
    exit 1
  fi
  echo "imsg: $key already uploaded, left as is"
elif grep -qE '\(404\)|Not Found' "$head_err"; then
  aws s3 cp "$dir/imsg" "s3://$R2_BUCKET/$key" \
    --endpoint-url "$R2_ENDPOINT" \
    --content-type application/octet-stream \
    --metadata "sha256=$sha" \
    --no-progress
  echo "imsg: uploaded $key ($size bytes)"
else
  cat "$head_err" >&2
  exit 1
fi
echo "imsg: https://dl.codecast.sh/$key"
