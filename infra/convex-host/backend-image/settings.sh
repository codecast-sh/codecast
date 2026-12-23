#!/bin/bash
# Takes the two clean-up settings (ct-117591) out of the backend again. Run as root on the production host from the
# watching machine, in the directory that holds switch.sh there:
#
#   ssh convex-prod 'sudo bash -s rescue' < settings.sh   codecast is down since the restart: removes them and starts it
#   ssh convex-prod 'sudo bash -s back' < settings.sh     codecast serves: one more restart, without them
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

back() {
  local plan differ
  answers || stop "codecast does not answer; this is for rescue"
  ! systemctl is-active -q convex-switch || stop "a switch is still running"
  # With the settings still in the file, compose must find nothing to change, of any kind.
  plan=$(dc up -d --no-deps --pull never --dry-run "$SERVICE" 2>&1) || stop "compose cannot plan a restart"
  ! grep -qi recreate <<<"$plan" || { differ=$(names); stop "something else changed since the backend started: ${differ:-no environment value, so look at $FILE}"; }
  remove || stop "cannot edit $DIR/.env"
  differ=$(names)
  [ "$differ" = "$BOTH" ] || { cat /root/convex-env.with-settings >"$DIR/.env"; stop "expected exactly the two settings to differ, found: ${differ:-none}. The file is as it was"; }
  echo "exactly these differ: $differ"
  ACCEPT_DRIFT=1 bash "$TOOL" go codecast/convex-backend:before-switch
}

rescue() {
  grep -q ' undo: ' "$RUNS/last/log" || stop "the log has no undo line, so the start has not failed yet"
  ! answers || stop "codecast answers"
  remove || stop "cannot edit $DIR/.env"
  systemctl stop convex-switch 2>/dev/null # its undo may be waiting 3 minutes on a start that cannot work
  bash "$TOOL" back || exit 1
  for _ in $(seq 180); do
    answers && { echo "$(date -u +%T) codecast answers, without the settings"; exit 0; }
    sleep 1
  done
  stop "still no answer after 3 minutes: STILL DOWN, or STUCK in WATCH.md"
}

case ${1:-} in names | back | rescue) "$1" ;; *) echo 'say names, back or rescue'; exit 2 ;; esac
