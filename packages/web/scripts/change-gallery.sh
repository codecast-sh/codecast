#!/bin/bash
# Builds the code-change gallery (packages/web/preview/changes) as a static page, checks that nothing private is in it,
# and publishes it. Republishing from the same checkout keeps the page's address.
#
#   packages/web/scripts/change-gallery.sh            build, check, publish
#   packages/web/scripts/change-gallery.sh --build    build and check only
set -euo pipefail
cd "$(dirname "$0")/.."
npx vite build --config vite.gallery.config.ts --logLevel error
bun scripts/check-gallery-bundle.ts dist-gallery
if [ "${1:-}" != "--build" ]; then
  cast publish dist-gallery --title "Code changes, every screen (sample data)"
fi
