# Use this checkout's CLI so the send can move safely before the next CLI release.
DEPLOY_CLI="$(git rev-parse --show-toplevel)/packages/cli/src/index.ts"
deploy_phase() {
  if [[ -n "${CAST_DEPLOY_ID:-}" ]]; then
    CODECAST_NO_AUTO_UPDATE=1 bun "$DEPLOY_CLI" line deploy send-phase "$CAST_DEPLOY_ID" "$1"
  fi
}
