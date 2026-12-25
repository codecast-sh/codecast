#!/bin/bash
# Moves the running Convex backend to another image already loaded on this host, and puts the old one back by itself
# when the new one does not answer. Run as root on the host.
#
#   bash switch.sh check <image>   reads only (and boots the image beside production, with no network or data)
#   bash switch.sh go <image>      the same checks, then the switch, detached: losing the shell changes nothing
#   bash switch.sh back            puts back the compose file the last `go` saved, detached; with AGAIN=1 it restarts the
#                                  backend even when the old image already serves, to apply what changed in .env
#   bash switch.sh log             the last run's log; its final line starts with DONE, UNDONE, REFUSED or STUCK
#
# The old container is stopped and removed before compose creates the new one. Left to `docker compose up`, a container
# Docker cannot stop in time ("PID n is zombie and can not be killed") aborts the recreate halfway, with the old one
# dead and the new one never started: 3 minutes down on 2026-12-09, 5 on 2026-12-15. The backend took about 2 minutes to
# exit each time, even on a clean stop (2026-12-10), so that wait has its own limit: the new image gets all of LIMIT to
# answer, and putting the old one back would have to sit through the same wait.
set -uo pipefail
DIR=${DIR:-/srv/convex} FILE=${FILE:-docker-compose.yml} SERVICE=${SERVICE:-backend} URL=${URL:-http://127.0.0.1:3210}
RUNS=${RUNS:-/root/convex-switch} STOP_LIMIT=${STOP_LIMIT:-600} SHIM_AFTER=${SHIM_AFTER:-240} LIMIT=${LIMIT:-180} UNDO_LIMIT=${UNDO_LIMIT:-1800}
QUERY=${QUERY:-auth:signInProviders} HTTP_ACTION=${HTTP_ACTION:-/.well-known/oauth-protected-resource}
NODE_ACTION=${NODE_ACTION:-} # codecast has no Node action, so production has none to ask
ACCEPT_DRIFT=${ACCEPT_DRIFT:-} AGAIN=${AGAIN:-}
cmd=${1:-} new=${2:-}
self=$(realpath "$0") # before leaving the directory a relative path starts from
cd "$DIR" || exit 2
declare -A since_stop=() # container: when it was first told to stop, kept across every pass of an undo
undoing=

docker() { timeout 40 docker "$@"; } # a Docker that hangs must not hang the undo
say() { echo "$(date -u +%T) $*"; }
end() { say "$*"; case $1 in DONE) exit 0 ;; *) exit 1 ;; esac; }
dc() { docker compose -f "$FILE" "$@"; }
ids() { docker ps -aq --no-trunc --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$SERVICE"; }
# config <python expression over the service `s`>: the compose file as compose reads it. It holds secrets, so only the
# answer leaves the pipe.
config() { dc config --format json 2>/dev/null | python3 -c "import json,sys; d=json.load(sys.stdin); s=d['services']['$SERVICE']; print($1)"; }
answers() { [ "$(curl -s -m 3 -o /dev/null -w '%{http_code}' "$URL/version")" = 200 ]; }

# Boots the image alone: its own empty database, no network, a small share of the machine.
trial() {
  local c ok=
  c=$(docker run -d --network none --memory 4g --cpus 4 "$new") || return 1
  for _ in $(seq 30); do
    docker exec "$c" bash -c 'exec 3<>/dev/tcp/127.0.0.1/3210; printf "GET /version HTTP/1.0\r\n\r\n" >&3; head -1 <&3 | grep -q " 200"' 2>/dev/null && { ok=1; break; }
    sleep 1
  done
  [ $ok ] || docker logs --tail 5 "$c" 2>&1 | cut -c1-300
  docker rm -fv "$c" >/dev/null
  [ $ok ]
}

check() {
  local n drift
  project=$(dc config --format json 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["name"])') || end REFUSED "compose cannot read $DIR/$FILE"
  n=$(ids | wc -l); [ "$n" = 1 ] || end REFUSED "expected one $SERVICE container, found $n"
  running=$(ids) old=$(config "s['image']") memory=$(docker inspect -f '{{.HostConfig.Memory}}' "$running")
  for i in "$old" "$new"; do docker image inspect "$i" >/dev/null 2>&1 || end REFUSED "image not loaded here: $i"; done
  [ "$(docker image inspect -f '{{.Id}}' "$old")" = "$(docker inspect -f '{{.Image}}' "$running")" ] || end REFUSED "the running container is not the image $FILE names"
  [ "$old" != "$new" ] || end REFUSED "$FILE already names $new"
  n=$(grep -cF "image: $old" "$FILE"); [ "$n" = 1 ] || end REFUSED "$FILE names the old image on $n lines, expected 1"
  # A recreate also applies whatever else changed in the compose file or .env since the container started.
  if [ "$(dc up -d --no-deps --pull never --dry-run "$SERVICE" 2>&1 | grep -ci recreate)" != 0 ]; then
    drift=$(CID=$running config "' '.join(k for k,v in (s.get('environment') or {}).items() if f'{k}={v}' not in json.loads(__import__('subprocess').check_output(['docker','inspect','-f','{{json .Config.Env}}',__import__('os').environ['CID']]))) or 'no environment value'")
    say "DRIFT: $FILE or .env changed since the container started, and any restart applies it. Differing settings: $drift"
    [ "$ACCEPT_DRIFT" ] || end REFUSED "look at the drift, then run with ACCEPT_DRIFT=1"
  fi
  # The same questions as after the switch: one that fails on today's image would say nothing about the new one.
  now=$running
  passes $((SECONDS + 90)) || end REFUSED "the backend does not pass the checks now, so they could not judge the new image"
  say "memory limit: running $memory, compose file $(config "s.get('mem_limit', 0)") (the running one is kept)"
  trial || end REFUSED "$new does not start on this machine"
  say "READY: $old -> $new"
}

# force <container> <seconds waited>: ends one that Docker could not stop and that no longer serves. First everything
# left in it is killed. Later its containerd shim is, which makes Docker record the exit: a killed process never runs
# code again, so the new container is safe to start while the kernel is still taking the old one apart. A stuck shim makes
# `docker inspect` of its container hang while `docker ps` still answers, so nothing here inspects it.
force() {
  local pid= shim group=/sys/fs/cgroup/system.slice/docker-$1.scope
  shim=$(pgrep -f "containerd-shim.* -id $1 ") && pid=$(pgrep -P "$shim" | head -1)
  say "waited $2 s; process ${pid:-?}: $(awk '/^(State|Threads):/{printf "%s ", $2}' "/proc/${pid:-none}/status" 2>/dev/null || echo gone), holds $(awk '{printf "%.1f", $1/2^30}' "$group/memory.current" 2>/dev/null || echo 0) GiB"
  echo 1 2>/dev/null >"$group/cgroup.kill"
  [ "$2" -ge "$SHIM_AFTER" ] || return 0
  [ "$shim" ] && kill -9 "$shim" && say "killed the container's shim ($shim)"
}

# Until every container of the service is stopped and gone. Gives up when the time is up, or when one that will not stop
# still serves after a minute. An undo only comes here for a container that is not the old one serving, so there it is forced
# whatever it answers. SIGINT is the only signal the backend shuts down cleanly on; Docker kills it 10 s later.
clear_old() {
  local until=$1 began=$SECONDS c all left said=
  while :; do
    left=
    all=$(ids) || left=1
    for c in $all; do
      : "${since_stop[$c]:=$SECONDS}"
      [ $said ] || docker update --restart=no "$c" >/dev/null 2>&1
      docker stop --signal SIGINT --time 10 "$c" >/dev/null 2>"$run/err" || { [ $said ] || say "stop: $(cut -c1-250 "$run/err" | head -1)"; }
      case $(docker ps -a --filter "id=$c" --format '{{.State}}' || echo unknown) in
        exited | dead | created) docker rm "$c" >/dev/null 2>"$run/err" || { say "remove: $(cut -c1-250 "$run/err" | head -1)"; left=1; } ;;
        '') ;;
        *) left=1; { [ ! "$undoing" ] && answers; } || force "$c" $((SECONDS - since_stop[$c])) ;;
      esac
    done
    [ $left ] || return 0
    [ "$SECONDS" -lt "$until" ] || return 1
    ! { [ $((SECONDS - began)) -ge 60 ] && answers; } || return 1
    [ $said ] || { say "Docker has not let go of the old container; trying again until it does"; said=1; }
    sleep 5
  done
}

start() {
  dc up -d --no-deps --pull never "$SERVICE" >"$run/err" 2>&1 || { say "start: $(grep -i error "$run/err" | cut -c1-250 | tail -1)"; return 1; }
  now=$(ids)
  [ "$(docker inspect -f '{{.HostConfig.Memory}}' "$now")" = "$memory" ] || docker update --memory "$memory" --memory-swap "$memory" "$now" >/dev/null 2>&1 || say "memory limit not restored to $memory"
}

# ask <query|action> <path>: the answer's JSON. The key is made in the container and never leaves this script.
ask() {
  curl -s -m 20 -K - "$URL/api/$1" -H 'content-type: application/json' -d "{\"path\":\"$2\",\"args\":{},\"format\":\"json\"}" <<<"header = \"Authorization: Convex $key\""
}
good() { python3 -c 'import json,sys; sys.exit(json.load(sys.stdin).get("status") != "success")' 2>/dev/null; }

# Each check passes once; a cron counts only when it finished well after the start.
passes() {
  local until=$1 since key= waiting="version query http-action ${NODE_ACTION:+node-action }cron" c next
  since=$(date +%s)
  while [ "$waiting" ]; do
    next=
    [ "$key" ] || key=$(docker exec "$now" ./generate_admin_key.sh 2>/dev/null | tail -1)
    for c in $waiting; do
      case $c in
        version) answers ;;
        query) ask query "$QUERY" | good ;;
        http-action) [ "$(curl -s -m 20 -o /dev/null -w '%{http_code}' "$URL/http$HTTP_ACTION")" = 200 ] ;;
        node-action) ask action "$NODE_ACTION" | good ;;
        cron) ask query _system/frontend/listCronJobs | python3 -c 'import json,sys; since=int(sys.argv[1])*10**9; r=[j["lastRun"] for j in json.load(sys.stdin)["value"] if j["lastRun"]]; sys.exit(not any(int(x["ts"])>since and x["status"]["type"]=="success" for x in r))' "$since" 2>/dev/null ;;
      esac && say "ok: $c" || next="$next $c"
    done
    waiting=${next# }
    [ "$waiting" ] || return 0
    # A Docker that cannot say (a stuck shim) is no crash: the time limit judges that.
    [ "$(docker inspect -f '{{.RestartCount}}' "$now" 2>/dev/null || echo 0)" -lt 3 ] || { say "it keeps crashing"; docker logs --tail 5 "$now" 2>&1 | cut -c1-300; return 1; }
    [ "$SECONDS" -lt "$until" ] || { say "no answer in time from: $waiting"; return 1; }
    sleep 1
  done
}

serves_old() { answers || return 1; [ "$(ids)" = "${running:-none}" ] || [ "$(docker inspect -f '{{.Image}}' $(ids) 2>/dev/null)" = "$(docker image inspect -f '{{.Id}}' "$old")" ]; }

# Until the old image serves. Nothing here gives up while time is left, since stopping early would leave the site down,
# and nothing stops the old image once it answers: a check that still fails then is for a person.
undo() {
  local until=$((SECONDS + UNDO_LIMIT)) warn=$((SECONDS + 180)) t
  undoing=1
  cat "$run/$FILE" >"$FILE"
  say "undo: $FILE is the old one again"
  while [ "$SECONDS" -lt "$until" ]; do
    if ! serves_old && clear_old $((SECONDS + 30)) && start; then
      t=$((SECONDS + LIMIT)); until serves_old || [ "$SECONDS" -ge "$t" ]; do sleep 1; done
    fi
    if serves_old; then
      now=$(ids)
      docker update --restart=unless-stopped "$now" >/dev/null
      passes $((SECONDS + 90)) || say "the old image serves and is left alone, but a person should look at that check"
      return 0
    fi
    [ "$SECONDS" -lt "$warn" ] || say "STILL DOWN: the old image is not back yet, a person should look"
    sleep 2
  done
  return 1
}

switch() {
  check
  mkdir -p "$run"
  cp -p "$FILE" "$run/$FILE"
  echo "$memory" >"$run/memory"
  docker tag "$old" codecast/convex-backend:before-switch # keeps it from a prune
  sed "s|image: $old\$|image: $new|" "$run/$FILE" >"$run/new.yml"
  [ "$(diff "$run/$FILE" "$run/new.yml" | grep -c '^>')" = 1 ] || end REFUSED "could not edit the image line alone"
  cat "$run/new.yml" >"$FILE"
  say "switching; the old compose file is $run/$FILE"
  local t=$SECONDS
  if clear_old $((t + STOP_LIMIT)) && start && passes $((SECONDS + LIMIT)); then end DONE "$new is serving, $((SECONDS - t)) s after the old one was told to stop"; fi
  undo && end UNDONE "$old is serving again, $((SECONDS - t)) s after the switch began"
  end STUCK "the old image is not back: Docker needs a person"
}

back() {
  project=$(dc config --format json 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["name"])')
  cat "$run/$FILE" >"$FILE"
  old=$(config "s['image']") memory=$(cat "$run/memory")
  local t=$SECONDS
  [ ! "$AGAIN" ] || { undoing=1; say "stopping the backend, to start it again"; clear_old $((t + STOP_LIMIT)); }
  undo && end DONE "the old image is serving, $((SECONDS - t)) s later"
  end STUCK "the old image is not back: Docker needs a person"
}

case $cmd in
  check) [ "$new" ] || exit 2; check ;;
  go | back)
    [ "$cmd" = back ] || [ "$new" ] || exit 2
    mkdir -p "$RUNS"; chmod 700 "$RUNS"
    if [ "$cmd" = go ]; then run=$RUNS/$(date -u +%Y%m%dT%H%M%S); mkdir "$run"; else run=$(ls "$RUNS"/2*/"$FILE" 2>/dev/null | tail -1); run=${run%/*}; [ "$run" ] || { echo "no saved compose file"; exit 2; }; fi
    cp "$self" "$run/switch.sh" || { echo "NOT STARTED: cannot copy $self"; exit 1; }
    systemd-run --quiet --collect --unit convex-switch -p StandardOutput="append:$run/log" -p StandardError="append:$run/log" \
      -E DIR="$DIR" -E FILE="$FILE" -E SERVICE="$SERVICE" -E URL="$URL" -E STOP_LIMIT="$STOP_LIMIT" -E SHIM_AFTER="$SHIM_AFTER" -E LIMIT="$LIMIT" -E UNDO_LIMIT="$UNDO_LIMIT" -E QUERY="$QUERY" \
      -E HTTP_ACTION="$HTTP_ACTION" -E NODE_ACTION="$NODE_ACTION" -E ACCEPT_DRIFT="$ACCEPT_DRIFT" -E AGAIN="$AGAIN" -E HOME=/root -E run="$run" \
      /bin/bash "$run/switch.sh" "run-$cmd" "$new" || exit 1
    ln -sfn "$run" "$RUNS/last"; echo "running detached; log: $run/log" ;;
  run-go) switch ;;
  run-back) back ;;
  log) cat "$RUNS/last/log" ;;
  *) sed -n '2,13p' "$0"; exit 2 ;;
esac
