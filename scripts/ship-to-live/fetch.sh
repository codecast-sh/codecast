#!/bin/bash
# Pull the rows the Ship → Live page reads into $1 (default ~/.local/state/ship-to-live/data), with this machine's own
# cast login (fetch.ts). Nothing reads GitHub: gh and git keep their token in the login keychain, which cron cannot read
# (Union's deploys are in the deploys table).
set -euo pipefail
export PATH="$HOME/.bun/bin:$PATH"
exec bun "$(dirname "$0")/fetch.ts" "${1:-$HOME/.local/state/ship-to-live/data}"
