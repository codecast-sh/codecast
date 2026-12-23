#!/bin/bash
set -e

cd "$(dirname "$0")/.."

FORCE_UPDATE=false
BUMP_TYPE="patch"
NO_BUMP=false
SKIP_CHECKS=false

while [[ $# -gt 0 ]]; do
  case $1 in
    --force)
      FORCE_UPDATE=true
      shift
      ;;
    --no-bump)
      NO_BUMP=true
      shift
      ;;
    --skip-checks)
      SKIP_CHECKS=true
      shift
      ;;
    patch|minor|major)
      BUMP_TYPE="$1"
      shift
      ;;
    *)
      echo "Usage: ./scripts/deploy.sh [patch|minor|major] [--force] [--no-bump] [--skip-checks]"
      echo "  patch|minor|major  Which part moves past the highest release so far (default: patch)"
      echo "  --force            Force all remote clients to update immediately"
      echo "  --no-bump          Redeploy the published version (recovery after partial failure)"
      echo "  --skip-checks      Skip the pre-deploy typecheck + test gate (NOT recommended)"
      exit 1
      ;;
  esac
done

# Pre-deploy gate: never ship binaries that don't typecheck or pass tests.
# Hard-gates by default; `--skip-checks` is an explicit, discouraged override.
if [[ "$SKIP_CHECKS" == "true" ]]; then
  echo "WARNING: skipping pre-deploy typecheck + test gate (--skip-checks)"
else
  echo "Running pre-deploy checks (typecheck + tests)..."
  echo "  cast check cli"
  if ! bun run typecheck; then
    echo "ABORT: typecheck failed — fix the type errors or pass --skip-checks to override." >&2
    exit 1
  fi
  echo "  bun test src/"
  if ! bun test src/; then
    echo "ABORT: cli tests failed — fix the failures or pass --skip-checks to override." >&2
    exit 1
  fi
  echo "Pre-deploy checks passed."
fi

if [ -f .env.deploy ]; then
  export $(cat .env.deploy | xargs)
fi

: "${AWS_ACCESS_KEY_ID:?Set AWS_ACCESS_KEY_ID or create .env.deploy}"
: "${AWS_SECRET_ACCESS_KEY:?Set AWS_SECRET_ACCESS_KEY or create .env.deploy}"

# Clients refuse a latest.json that no pinned key signed
# (docs/architecture/release-signing.md), so this path never publishes one
# unsigned. CI is the release path and holds the key; this script signs only
# with a key the person running it passes in RELEASE_MANIFEST_SIGNING_KEY for
# this run, and otherwise stops here, before anything is built or uploaded.
RELEASE_MANIFEST_KEY_ID="cli-release-2026"
RELEASE_MANIFEST_PUBLIC_KEY=$(sed -n "s/.*\"$RELEASE_MANIFEST_KEY_ID\": \"\([^\"]*\)\".*/\1/p" src/releaseTrust.ts)
if [[ -z "${RELEASE_MANIFEST_SIGNING_KEY:-}" || -z "$RELEASE_MANIFEST_PUBLIC_KEY" ]]; then
  echo "ABORT: latest.json must be signed and RELEASE_MANIFEST_SIGNING_KEY is not set. Cut the release from CI: gh workflow run cut-cli-release.yml -R codecast-sh/codecast" >&2
  exit 1
fi
export RELEASE_MANIFEST_SIGNING_KEY

R2_BUCKET="codecast"
: "${R2_ENDPOINT:?Set R2_ENDPOINT (e.g. https://<account-id>.r2.cloudflarestorage.com)}"
export AWS_DEFAULT_REGION="auto"
BINARIES_DIR="../web/binaries"
# The exact outputs of one build-binaries.sh run. Every consumer (R2 upload,
# prewarm, GitHub release) iterates this list — never glob the dir, which
# accumulates strays across runs (a local `cast` symlink once shipped to R2
# as a duplicate object).
ARTIFACTS=(codecast-darwin-arm64 codecast-darwin-x64 codecast-linux-arm64 codecast-linux-x64 codecast-windows-x64.exe)

# The version lives on its release tag (ct-112573): one past the highest v* tag and the
# published latest.json, never a bump committed to main. The release is cut from HEAD,
# which must be on main. R2 is the authoritative latest.json; dl.codecast.sh serves it.
REPO_ROOT="$(cd ../.. && pwd)"
git fetch -q origin main --tags
SOURCE_SHA=$(git rev-parse HEAD)
if ! git merge-base --is-ancestor "$SOURCE_SHA" origin/main; then
  echo "ABORT: HEAD ($SOURCE_SHA) is not on origin/main; a release is cut from a main commit." >&2
  exit 1
fi
# Two commands, not a pipe: `set -e` ignores a failing left-hand side, and a
# download that quietly produced nothing would compare against an empty string.
aws s3 cp "s3://$R2_BUCKET/latest.json" /tmp/codecast-published-latest.json \
  --endpoint-url "$R2_ENDPOINT"
PUBLISHED_VERSION=$(jq -r '.version' /tmp/codecast-published-latest.json)
PUBLISHED_SOURCE=$(jq -r '.sourceCommit // ""' /tmp/codecast-published-latest.json)
# latest.json moves forward by commit, not only by version: a version counted from the tags is always higher, so an
# older checkout would otherwise publish older code as newer (ct-49566).
if [[ -n "$PUBLISHED_SOURCE" ]] && ! git merge-base --is-ancestor "$PUBLISHED_SOURCE" "$SOURCE_SHA" 2>/dev/null; then
  echo "ABORT: the published release was built from $PUBLISHED_SOURCE, which HEAD ($SOURCE_SHA) does not hold; release from a main commit at or after it." >&2
  exit 1
fi
if [[ "$NO_BUMP" == "true" ]]; then
  VERSION="$PUBLISHED_VERSION"
else
  TAGS=$(git ls-remote --tags --refs origin 'refs/tags/v*')
  HIGHEST=$( { printf '%s\n' "$TAGS" | sed -E 's#.*refs/tags/v##'; echo "$PUBLISHED_VERSION"; } |
    { grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' || true; } | sort -t. -k1,1n -k2,2n -k3,3n | tail -1)
  IFS='.' read -r MAJOR MINOR PATCH <<< "$HIGHEST"
  case "$BUMP_TYPE" in
    major) MAJOR=$((MAJOR + 1)); MINOR=0; PATCH=0 ;;
    minor) MINOR=$((MINOR + 1)); PATCH=0 ;;
    patch) PATCH=$((PATCH + 1)) ;;
  esac
  VERSION="$MAJOR.$MINOR.$PATCH"
fi
GATE_ARGS=(--channel "CLI" --published "$PUBLISHED_VERSION" --next "$VERSION")
# --no-bump exists to republish the current version after a partial failure.
if [[ "$NO_BUMP" == "true" ]]; then
  GATE_ARGS+=(--allow-equal)
fi
bun "$REPO_ROOT/scripts/ci/release-version-gate.ts" "${GATE_ARGS[@]}"

# The build embeds package.json's version; the tree gets it back when the script ends.
trap 'git checkout -q -- package.json npm/package.json npm/checksums.json' EXIT
jq --arg v "$VERSION" '.version = $v' package.json > package.json.tmp && mv package.json.tmp package.json
echo "Version: $VERSION from ${SOURCE_SHA:0:10}"

echo "Deploying codecast CLI v$VERSION"

# Build binaries. build-binaries.sh builds and signs the cast computer helper
# once, embeds it in the two darwin binaries and verifies it there, so the
# laptop path and CI ship the same helper by the same steps. Naming it here
# keeps the deploy log as answerable as the CI manifest about which helper went
# out. (ct-49524)
echo ""
echo "Building binaries..."
./scripts/build-binaries.sh
if [[ -f "$BINARIES_DIR/computer-helper.json" ]]; then
  jq -r '"cast computer helper \(.version): sha256 \(.sha256), \(.authority)"' "$BINARIES_DIR/computer-helper.json"
fi

# The release tag on the source commit: the version's only record in git, pushed before anything is public. A push
# that fails (another release took v$VERSION, from another commit) stops here, so nothing publishes under its name.
if ! git rev-parse -q --verify "refs/tags/v$VERSION" >/dev/null; then
  git tag -a "v$VERSION" "$SOURCE_SHA" -m "Codecast CLI $VERSION"
fi
if ! git push origin "refs/tags/v$VERSION"; then
  echo "ABORT: pushing tag v$VERSION failed; nothing is published. Is v$VERSION another release's? git ls-remote --tags origin v$VERSION" >&2
  exit 1
fi
if [[ "$(git rev-parse "v$VERSION^{commit}")" != "$SOURCE_SHA" ]]; then
  echo "ABORT: v$VERSION names $(git rev-parse "v$VERSION^{commit}"), not HEAD ($SOURCE_SHA); nothing is published. Release a new version from HEAD." >&2
  exit 1
fi

# Upload binaries
echo ""
echo "Uploading binaries to R2..."
for filename in "${ARTIFACTS[@]}"; do
  echo "  $filename"
  aws s3 cp "$BINARIES_DIR/$filename" "s3://$R2_BUCKET/$filename" \
    --endpoint-url "$R2_ENDPOINT" \
    --content-type "application/octet-stream" \
    --quiet
done

# The signed imsg goes to its content-addressed key; these binaries already
# carry its hash (build-binaries.sh), so it must be there before they publish.
./scripts/imsg-upload.sh "$BINARIES_DIR"

# Generate checksums and latest.json
echo ""
echo "Generating latest.json..."
LATEST_JSON=$(cat <<EOF
{
  "version": "$VERSION",
  "sourceCommit": "$SOURCE_SHA",
  "released": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "binaries": {
    "darwin-arm64": {
      "url": "https://dl.codecast.sh/codecast-darwin-arm64",
      "sha256": "$(shasum -a 256 "$BINARIES_DIR/codecast-darwin-arm64" | cut -d' ' -f1)"
    },
    "darwin-x64": {
      "url": "https://dl.codecast.sh/codecast-darwin-x64",
      "sha256": "$(shasum -a 256 "$BINARIES_DIR/codecast-darwin-x64" | cut -d' ' -f1)"
    },
    "linux-arm64": {
      "url": "https://dl.codecast.sh/codecast-linux-arm64",
      "sha256": "$(shasum -a 256 "$BINARIES_DIR/codecast-linux-arm64" | cut -d' ' -f1)"
    },
    "linux-x64": {
      "url": "https://dl.codecast.sh/codecast-linux-x64",
      "sha256": "$(shasum -a 256 "$BINARIES_DIR/codecast-linux-x64" | cut -d' ' -f1)"
    },
    "windows-x64": {
      "url": "https://dl.codecast.sh/codecast-windows-x64.exe",
      "sha256": "$(shasum -a 256 "$BINARIES_DIR/codecast-windows-x64.exe" | cut -d' ' -f1)"
    }
  }
}
EOF
)

echo "$LATEST_JSON" > /tmp/latest.json
SIGNER="$REPO_ROOT/platform/packages/cli-kit/release/sign-manifest.ts"
rm -f /tmp/latest.json.sig
bun "$SIGNER" --manifest /tmp/latest.json --key-id "$RELEASE_MANIFEST_KEY_ID" --out /tmp/latest.json.sig
bun "$SIGNER" --verify --manifest /tmp/latest.json --sig /tmp/latest.json.sig --public-key "$RELEASE_MANIFEST_PUBLIC_KEY"
# Same order as the finalize workflow: the manifest, then its signature. A client
# checking in between refuses the new bytes under the old signature for that one
# poll and takes them on the next.
aws s3 cp /tmp/latest.json "s3://$R2_BUCKET/latest.json" \
  --endpoint-url "$R2_ENDPOINT" \
  --content-type "application/json" \
  --cache-control "no-cache, no-store, must-revalidate" \
  --quiet
aws s3 cp /tmp/latest.json.sig "s3://$R2_BUCKET/latest.json.sig" \
  --endpoint-url "$R2_ENDPOINT" \
  --content-type "application/json" \
  --cache-control "no-cache, no-store, must-revalidate" \
  --quiet

echo ""
echo "Deployed v$VERSION"
echo "  https://dl.codecast.sh/latest.json"

# Prewarm the CDN BEFORE force-update flips the fleet: the first fetch of each
# binary after upload streams from the R2 origin (slow from distant edges),
# and force-update makes every daemon download within ~5 minutes. One GET
# through the public domain caches at this edge and, with Tiered Cache enabled
# on the zone, at the upper tier all other edges fill from. Best-effort.
echo "Prewarming CDN..."
for b in "${ARTIFACTS[@]}"; do
  curl -so /dev/null --max-time 300 -w "  $b: %{speed_download} B/s\n" "https://dl.codecast.sh/$b" || echo "  $b: prewarm failed (non-fatal)"
done

# Sync the npm distribution package (version + per-platform checksums).
# npm/install.js and the Homebrew formula both install the GitHub release
# assets for exactly this version, verified against these hashes.
sha() { shasum -a 256 "$BINARIES_DIR/$1" | cut -d' ' -f1; }
jq --arg v "$VERSION" '.version = $v' npm/package.json > npm/package.json.tmp && mv npm/package.json.tmp npm/package.json
jq -n \
  --arg da "$(sha codecast-darwin-arm64)" \
  --arg dx "$(sha codecast-darwin-x64)" \
  --arg la "$(sha codecast-linux-arm64)" \
  --arg lx "$(sha codecast-linux-x64)" \
  --arg wx "$(sha codecast-windows-x64.exe)" \
  '{"darwin-arm64":$da,"darwin-x64":$dx,"linux-arm64":$la,"linux-x64":$lx,"windows-x64":$wx}' \
  > npm/checksums.json

if [[ "$FORCE_UPDATE" == "true" ]]; then
  echo ""
  echo "Setting minimum CLI version to force remote updates..."
  codecast force-update "$VERSION"
else
  echo ""
  echo "To force all remote clients to update:"
  echo "  codecast force-update $VERSION"
fi

# GitHub release: tag v$VERSION and attach the same binaries that went to R2.
# Runs last and never fails the deploy — R2 + force-update are the real release;
# this is the public changelog. On --no-bump redeploys the release already
# exists, so just refresh its assets.
echo ""
echo "Publishing GitHub release v$VERSION..."
RELEASE_FILES=("${ARTIFACTS[@]/#/$BINARIES_DIR/}")
if gh release view "v$VERSION" >/dev/null 2>&1; then
  # A --no-bump rerun after a failed partial deploy refreshes these assets
  # while R2 may still hold the old bytes; R2 is authoritative mid-incident.
  gh release upload "v$VERSION" "${RELEASE_FILES[@]}" --clobber \
    || echo "  WARNING: asset refresh failed (non-fatal)"
else
  gh release create "v$VERSION" "${RELEASE_FILES[@]}" --verify-tag --generate-notes \
    || echo "  WARNING: GitHub release failed (non-fatal) — rerun: gh release create v$VERSION with the files in $BINARIES_DIR"
fi

# npm + Homebrew ride the GitHub release assets published above. Both are
# non-fatal: R2 + force-update are the real release, these are mirrors.
echo ""
echo "Publishing to npm..."
if [ -n "${NPM_TOKEN:-}" ]; then
  # Granular access token (bypass 2FA) from .env.deploy. The npmrc holds the
  # literal ${NPM_TOKEN} placeholder — npm expands it from the environment, so
  # the token itself never touches disk.
  NPMRC=$(mktemp)
  echo '//registry.npmjs.org/:_authToken=${NPM_TOKEN}' > "$NPMRC"
  (cd npm && npm publish --access public --userconfig "$NPMRC") \
    || echo "  WARNING: npm publish failed (non-fatal) — rerun: cd npm && npm publish --access public"
  command rm -f "$NPMRC"
elif npm whoami >/dev/null 2>&1; then
  (cd npm && npm publish --access public) \
    || echo "  WARNING: npm publish failed (non-fatal) — rerun: cd npm && npm publish --access public"
else
  echo "  WARNING: no NPM_TOKEN in .env.deploy and not logged in to npm — skipped. Rerun: cd npm && npm publish --access public"
fi

echo ""
echo "Updating Homebrew tap..."
FORMULA_B64=$(./scripts/make-formula.sh "$VERSION" npm/checksums.json | base64)
FORMULA_SHA=$(gh api repos/codecast-sh/homebrew-tap/contents/Formula/codecast.rb -q .sha 2>/dev/null || true)
gh api -X PUT repos/codecast-sh/homebrew-tap/contents/Formula/codecast.rb \
  -f message="codecast $VERSION" \
  -f content="$FORMULA_B64" \
  ${FORMULA_SHA:+-f sha="$FORMULA_SHA"} >/dev/null \
  && echo "  Formula updated to $VERSION" \
  || echo "  WARNING: tap update failed (non-fatal) — rerun: ./scripts/make-formula.sh $VERSION npm/checksums.json, push to codecast-sh/homebrew-tap"
