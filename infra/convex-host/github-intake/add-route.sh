#!/bin/bash
# Prints a Caddyfile with the intake's route in it: route.caddy ahead of the
# line that sends HTTP actions to the backend, hop.caddy at the end. Every
# other line stays as it is. A file that has the route comes out unchanged.
#   ./add-route.sh <Caddyfile>
set -euo pipefail
LIVE=$(cat "$1"; echo .) # The dot keeps the newlines at the end.
cd "${CADDY_PARTS:-$(dirname "$0")}"
if [[ $LIVE == *@github_app_deliveries* ]]; then printf '%s' "${LIVE%.}"; exit; fi
ANCHOR=$'\n\t@http_actions path '
BEFORE=${LIVE%%"$ANCHOR"*}
REST=${LIVE#*"$ANCHOR"}
if [[ $BEFORE == "$LIVE" || $REST == *"$ANCHOR"* ]]; then echo "no single @http_actions line in $1" >&2; exit 1; fi
printf '%s\n' "$BEFORE"
cat route.caddy
printf '%s%s' "${ANCHOR#?}" "${REST%.}"
cat hop.caddy
