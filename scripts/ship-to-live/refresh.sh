#!/bin/bash
# Refresh the live Ship click → Live page (ct-113738): fetch the rows, measure the rolling 7 days, render, republish.
# Republishing the same site directory keeps the page's URL. Every 6 hours from jb-m2-pro's m2 crontab, never 21:00
# to 22:30 UTC, the backend's peak (the server reads the whole window's runs each time); state, data and
# log live in ~/.local/state/ship-to-live. A run that finds another still going exits quietly.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
STATE="${SHIP_TO_LIVE_STATE:-$HOME/.local/state/ship-to-live}"
mkdir -p "$STATE"
LOCK="$STATE/refresh.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  # A lock older than an hour belongs to a run that died.
  [ -n "$(find "$LOCK" -maxdepth 0 -mmin +60 2>/dev/null)" ] && rmdir "$LOCK" && mkdir "$LOCK" || exit 0
fi
trap 'rmdir "$LOCK"' EXIT
"$HERE/fetch.sh" "$STATE/data"
python3 "$HERE/measure.py" --data "$STATE/data" --out "$STATE/out.json" --days 7 --trend-days 14 > "$STATE/summary.txt"
# The page's data links are absolute (https://a.codecast.sh/<slug>/...). The slug is read from the publish record at
# run time and never written here: this repository is public and the page is unlisted. A first publish has no slug
# yet, so it publishes once with relative links and then again with the absolute ones.
slug() { cast publish links "$STATE/site" --json 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin).get("slug",""))' 2>/dev/null || true; }
render() { python3 "$HERE/page.py" --in "$STATE/out.json" --site "$STATE/site" --files-url "${1:+https://a.codecast.sh/$1/}" >/dev/null; }
SLUG="$(slug)"
render "$SLUG"
cast publish "$STATE/site" "$@" >/dev/null
if [ -z "$SLUG" ]; then SLUG="$(slug)"; render "$SLUG"; cast publish "$STATE/site" >/dev/null; fi
echo "$(date '+%F %T') refreshed"
