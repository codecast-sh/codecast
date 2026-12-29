# Use this checkout's CLI so the send can move safely before the next CLI release.
DEPLOY_CLI="$(git rev-parse --show-toplevel)/packages/cli/src/index.ts"
deploy_phase() {
  if [[ -n "${CAST_DEPLOY_ID:-}" ]]; then
    CODECAST_NO_AUTO_UPDATE=1 bun "$DEPLOY_CLI" line deploy send-phase "$CAST_DEPLOY_ID" "$1"
  fi
}

# These two entry points always claim publication. A checkout from before the
# protocol has no launcher, so it cannot silently run an unguarded send.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -euo pipefail
  : "${CAST_DEPLOY_ID:?expected a deploy}"
  case "$1" in
    mobile) exec packages/mobile/scripts/ota.sh "$2" ;;
    desktop) exec scripts/cut-desktop-release.sh "$2" ;;
    *) exit 2 ;;
  esac
fi
