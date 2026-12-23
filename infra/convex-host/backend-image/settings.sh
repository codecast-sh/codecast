#!/bin/bash
# Takes the two clean-up settings (ct-117591) out of the backend again. Run as root on the production host from the
# watching machine, in the directory that holds switch.sh there:
#
#   ssh convex-prod 'sudo bash -s rescue' < settings.sh   codecast is down since the restart: removes them and starts it
#   ssh convex-prod 'sudo bash -s back' < settings.sh     one more restart, on the old version, without them
#   ssh convex-prod 'sudo bash -s names' < settings.sh    reads only: the settings that differ from the running backend
#
# `switch.sh check` cannot name a setting that was removed, so `back` proves by itself that nothing else goes with them.
set -uo pipefail
DIR=${DIR:-/srv/convex} FILE=${FILE:-docker-compose.yml} SERVICE=${SERVICE:-backend} URL=${URL:-http://127.0.0.1:3210}
RUNS=${RUNS:-/root/convex-switch} TOOL=${TOOL:-$PWD/switch.sh}
BOTH='DOCUMENT_RETENTION_BATCH_INTERVAL_SECONDS DOCUMENT_RETENTION_RATE_LIMIT'

stop() { echo "STOPPED: $*"; exit 1; }
dc() { timeout 40 docker compose --project-directory "$DIR" -f "$DIR/$FILE" "$@" </dev/null; }
answers() { for _ in 1 2 3; do [ "$(curl -s -m 3 -o /dev/null -w '%{http_code}' "$URL/version")" = 200 ] && return; done; return 1; }
remove() { cp -p "$DIR/.env" /root/convex-env.with-settings && sed -i '/^DOCUMENT_RETENTION_RATE_LIMIT=/d;/^DOCUMENT_RETENTION_BATCH_INTERVAL_SECONDS=/d' "$DIR/.env"; }

# Names only: the values are secrets. Changed, added and removed ones all count.
names() {
  local c; c=$(dc ps -q "$SERVICE") && [ "$c" ] || return 1
  dc config --format json | python3 -c '
import json, subprocess, sys
def env(kind, ref): return set(json.loads(subprocess.check_output(["docker", *kind, "-f", "{{json .Config.Env}}", ref], timeout=40)) or [])
c, service = sys.argv[1:]
want = {f"{k}={v}" for k, v in (json.load(sys.stdin)["services"][service].get("environment") or {}).items()}
has = env(["inspect"], c)
image = env(["image", "inspect"], subprocess.check_output(["docker", "inspect", "-f", "{{.Image}}", c], text=True).strip())
print(" ".join(sorted({e.split("=", 1)[0] for e in (want - has) | (has - want - image)})))' "$c" "$SERVICE"
}

# The version the night began with, by the compose file the last switch saved, as `switch.sh back` finds it.
saved() { ls "$RUNS"/2*/"$FILE" 2>/dev/null | tail -1; }

# Detached from here on: losing the shell changes nothing. Done only when the old image answers without the settings.
start_old() {
  local want c
  want=$(docker image inspect -f '{{.Id}}' "$(sed -n 's/^ *image: \(.*convex-backend.*\)$/\1/p' "$(saved)")") || stop "the old image is not on this host"
  AGAIN=1 bash "$TOOL" back || exit 1
  for _ in $(seq 360); do
    sleep 1
    c=$(dc ps -q "$SERVICE" 2>/dev/null) && [ "$c" ] && [ "$(timeout 10 docker inspect -f '{{.Image}}' "$c" 2>/dev/null)" = "$want" ] || continue
    ! timeout 10 docker inspect -f '{{json .Config.Env}}' "$c" | grep -qE "${BOTH/ /|}" || continue
    [ "$(curl -s -m 3 -o /dev/null -w '%{http_code}' "$URL/version")" = 200 ] || continue
    echo "$(date -u +%T) codecast answers, on the old version, without the settings"; exit 0
  done
  stop "no answer from the old version without the settings after 6 minutes: STILL DOWN, or STUCK in WATCH.md"
}

# Works again after it stopped halfway: it goes by what the running backend has, not by what the file still held.
back() {
  local run differ
  ! systemctl is-active -q convex-switch || stop "a switch is still running"
  run=$(saved) && [ "$run" ] || stop "no switch has run here"
  run=${run%/*}
  # The compose file must be one the switch wrote, so that putting the old one back changes the image line alone.
  cmp -s "$DIR/$FILE" "$run/$FILE" || cmp -s "$DIR/$FILE" "$run/new.yml" || stop "$FILE changed since the switch. Nothing was touched"
  remove || stop "cannot edit $DIR/.env"
  differ=$(names)
  [ "$differ" = "$BOTH" ] || { cat /root/convex-env.with-settings >"$DIR/.env"; stop "expected exactly the two settings to differ, found: ${differ:-none}. The file is as it was"; }
  echo "exactly these differ: $differ"
  start_old
}

rescue() {
  ! systemctl is-active -q convex-switch || grep -q ' undo: ' "$RUNS/last/log" || stop "the start has not failed yet: no undo line in the log"
  # The same `undo:` line also follows a `back` or a rescue, and stopping that start would only prolong the outage.
  ! systemctl is-active -q convex-switch || ! grep -q 'to start it again' "$RUNS/last/log" || stop "it is already being started without the settings: wait for the log's last line"
  ! answers || stop "codecast answers"
  remove || stop "cannot edit $DIR/.env"
  systemctl stop convex-switch 2>/dev/null # its undo may be waiting 3 minutes on a start that cannot work
  start_old
}

# An older switch.sh ignores AGAIN and would leave the settings on.
[ "${1:-}" = names ] || grep -q 'AGAIN' "$TOOL" 2>/dev/null || stop "$TOOL is missing or older than this script. Nothing was touched"
case ${1:-} in names | back | rescue) "$1" ;; *) echo 'say names, back or rescue'; exit 2 ;; esac
