#!/bin/bash
# The mobile deploy target's send (.codecast/deploy.toml): an over-the-air update of
# commit $1 to every EAS channel, for every platform app.json lists and every app version
# ota-versions.json lists (a phone takes only updates made for its own version). It publishes from a
# clean worktree at that commit, never from the shared checkout, whose uncommitted edits
# from other sessions are not part of the release. The app's gitignored env files are
# copied in, since the bundle reads them. The deploy run that calls this records the
# deploy (its Watch station), so this marks nothing itself.
set -euo pipefail

SHA="${1:?usage: ota.sh <sha>}"

source "$(dirname "$0")/../../../scripts/deploy-phase.sh"
deploy_phase preparing

# It runs on a release machine, which need not be one
# where someone ran `eas login` (dp-3801 to dp-3875 ran on a box without it). So eas signs
# in the same way everywhere: EXPO_TOKEN from the environment, else the Vault's
# expo-publish-token, put in eas's env alone; this machine's own login is the last resort.
# The secret is named by its short id: Union's Vault holds another expo-publish-token (sec-840),
# so the bare name resolves only where the checkout prefers the Codecast workspace, and every
# other machine stopped on "is in 2 workspaces" (dp-6080 to dp-6093).
EAS="${EAS:-npx -y eas-cli@latest}"
# Node gives each address 250 ms to connect. A busy connection takes a second or more to reach Expo,
# and eas then stops on "request to … failed, reason:" with no reason named (dp-8076, dp-8121, dp-8126).
export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--network-family-autoselection-attempt-timeout=5000"
# eas records a fingerprint of the native project with each update, and creating a new one needs more than
# the publish and view permissions the Vault's token has: any change to the app config stopped the send on
# "Entity not authorized: AppFingerprintEntity" (dp-8524). Phones match an update by app version, never by it.
export EAS_SKIP_AUTO_FINGERPRINT=1
EXPO_SECRET=sec-1143
if [ -z "${EXPO_TOKEN:-}" ]; then
  # Keep why the Vault read failed (no value yet, an ask-first secret, another workspace, the network): the stop says it.
  if VAULT_WHY="$(cast vault run "$EXPO_SECRET" -- true 2>&1 >/dev/null)"; then
    EAS="cast vault run $EXPO_SECRET -- $EAS"
  elif ! $EAS whoami >/dev/null 2>&1; then
    VAULT_WHY="$(printf '%s' "$VAULT_WHY" | tr '\n' ' ' | sed 's/  */ /g; s/ $//' | cut -c1-300)"
    echo "Expo sign-in required on $(hostname -s): no EXPO_TOKEN here, the Vault's expo-publish-token ($EXPO_SECRET) could not be used (${VAULT_WHY:-no reason given}), and no eas login on this machine" >&2
    exit 1
  fi
fi

ROOT="$(git rev-parse --show-toplevel)"
WT="$(mktemp -d "${TMPDIR:-/tmp}/codecast-ota.XXXXXX")"
cleanup() { rm -f "$WT".out.*; git -C "$ROOT" worktree remove --force "$WT" >/dev/null 2>&1 || rm -rf "$WT"; }
trap cleanup EXIT

# A connection to GitHub that dies is dropped within a minute: one with no such limit held a CLI release for 77 minutes (dp-9650).
export GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-$(git config core.sshCommand || echo ssh)} -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=4"

# Only the commit, and only when it is not here: a fetch of every branch moves origin/main too, and lost to another
# deploy's fetch of it ("cannot lock ref", dp-9652).
git -C "$ROOT" cat-file -e "$SHA^{commit}" 2>/dev/null || git -C "$ROOT" fetch --quiet --no-tags origin "$SHA"
git -C "$ROOT" worktree add --detach "$WT" "$SHA" >/dev/null
for f in .env .env.production; do
  if [ -f "$ROOT/packages/mobile/$f" ]; then cp "$ROOT/packages/mobile/$f" "$WT/packages/mobile/$f"; fi
done
(cd "$WT" && bun install --frozen-lockfile >/dev/null)

cd "$WT/packages/mobile"
MESSAGE="$(git log -1 --format=%s "$SHA")"
PLATFORMS="$(node -p "(require('./app.json').expo.platforms || ['ios','android']).join(' ')")"
# app.json's own version is always one of them, so a commit older than the list still publishes.
VERSIONS="$(node -p "[...new Set([...(require('fs').existsSync('./ota-versions.json') ? require('./ota-versions.json') : []), require('./app.json').expo.version])].join(' ')")"
# One update for all the platforms where there are two (--platform all is ios and android, never web).
case "$PLATFORMS" in *ios*android*|*android*ios*) PLATFORM=all ;; *) PLATFORM="$PLATFORMS" ;; esac
# Read whole before parsing, so a failing eas stops the send on its own error.
LISTED="$($EAS channel:list --json --non-interactive)"
CHANNELS="$(printf '%s' "$LISTED" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).currentPage.filter(c=>!c.isPaused).map(c=>c.name).join(" ")))')"
[ -n "$CHANNELS" ] || { echo "No EAS channels to publish to"; exit 1; }

# An update that ends on a network error or on a cut-off build is tried three times in all, 30 s and then 60 s apart; any other
# failure (the build, the config, the sign-in) stops the send at once. Only the last lines are read, where
# eas says why it stopped. Publishing the same commit twice leaves phones on the same code.
NETWORK_ERROR='request to https?://[^ ]+ failed, reason:|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|socket hang up'
# The build ended partway with no error of its own, eas said "Exported bundle(s)", and there was nothing to upload (dp-9839).
CUT_OFF_BUILD="Can't read JSON file: .*/dist/metadata\.json"
# Only the first publish bundles the app, which takes minutes. The rest send the same bundle (dist/), all at once: the
# channel and the app version are in the update's manifest, which eas writes at each publish, and not in the JavaScript.
# One after another, each took 20 s, and up to 80 s on a busy machine (dp-10318).
BUNDLED=
publish() {
  local try out="$WT.out.$1.$2"
  for try in 1 2 3; do
    if OTA_APP_VERSION="$2" $EAS update --channel "$1" --platform "$PLATFORM" $BUNDLED --message "$MESSAGE" --non-interactive 2>&1 | tee "$out"; then return 0; fi
    if [ "$try" = 3 ] || ! tail -n 15 "$out" | grep -E "$NETWORK_ERROR|$CUT_OFF_BUILD" >/dev/null; then return 1; fi
    echo "The network failed or the build was cut off on try $try of 3; trying again in $((try * 30))s"
    sleep $((try * 30))
  done
}

deploy_phase publishing
REST=()
for channel in $CHANNELS; do
  for version in $VERSIONS; do
    if [ -n "$BUNDLED" ]; then REST+=("$channel $version"); continue; fi
    echo "Publishing ${SHA:0:10} to $channel ($PLATFORM, app $version)"
    publish "$channel" "$version"
    BUNDLED=--skip-bundler
  done
done
# Each one's words are kept apart and printed once it has ended, a failed one's last, where the deploy looks for why.
# The send ends when all of them have.
PIDS=()
for one in ${REST[@]+"${REST[@]}"}; do
  publish $one >"$WT.out.log.${#PIDS[@]}" 2>&1 &
  PIDS+=($!)
done
FAILED=
for ((i = 0; i < ${#PIDS[@]}; i++)); do
  if wait "${PIDS[$i]}"; then echo "Published ${SHA:0:10} to ${REST[$i]}"; cat "$WT.out.log.$i"; else FAILED="$FAILED $i"; fi
done
for i in $FAILED; do echo "Could not publish ${SHA:0:10} to ${REST[$i]}"; cat "$WT.out.log.$i"; done
[ -z "$FAILED" ]
