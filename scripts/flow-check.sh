#!/usr/bin/env bash
# The change flow's Check for codecast: workspace.toml's [verify] command, run
# by `cast ws check` in the change's worktree. It runs `cast check` and keeps
# its verdict: 0 clean, 1 type errors (the change's), 2 no machine could judge
# it (Check stops as "Not checked here"). Every other exit passes through.
# A cast that knows --elsewhere (ct-112974) sends what this machine has no room
# for to a host that has it (`cast run hosts`), and that host's verdict is the
# answer. An older cast would read the flag as an unknown option and exit 1, a
# type error that is not there, so the flag goes only to a cast whose help
# names it.
# No room is not a verdict, so it waits for one (ct-113748): an exit that says
# no machine had room yet (75: a queue stayed full; 124: the pass outlived the
# wait; 2 naming every machine tried) is asked again after a pause. 70 (a
# watcher died, bun or tsc missing) gets one more ask only: waiting does not
# install a tool. Asks stop at FLOW_CHECK_WAIT_S, inside Verify's hour: an ask
# still running then is stopped here, since a Verify the runner kills exits
# 124 and reads as a failed check. Then it ends as 2, and the stop's last line
# repeats which machines the last ask tried, kept from its stderr as it streams.
# A project that passed stays passed: the tree does not change inside Verify, so
# the next ask names only the projects still without a verdict. Asking for all of
# them again let cast check stop this tree's idle watchers that had passed, to
# make room for the rest, and rebuild them on the next ask: every project passed
# at some point and the hour still ran out (ct-112332).
wait_s="${FLOW_CHECK_WAIT_S:-3500}"
pause_s="${FLOW_CHECK_PAUSE_S:-60}"
elsewhere=()
cast check --help 2>/dev/null | grep -q -- "--elsewhere" && elsewhere=(--elsewhere)
err="$(mktemp "${TMPDIR:-/tmp}/flow-check.XXXXXX")"
trap 'rm -f "$err" "$err.out" "$err.stopped"' EXIT
# The projects that have passed so far, and the ones the last ask said still
# have no verdict, less those: cast check names them in its own "run `cast check
# <projects>` again" hint, or in "no machine could check <projects>:". When it
# names none (an ask the deadline stopped, a cast that does not say), the next
# ask is the same as the first.
passed=" "
pending=()
known=0
# The machines the last finished ask tried: an ask the deadline stops has not
# named them yet, and its tee has already emptied $err.
tried=""
began=$SECONDS
left() { echo $((wait_s - (SECONDS - began))); }
# One ask, in a process group of its own so the deadline can stop all of it
# (cast check, the cast run it sent to a host, tee). A watcher it started keeps
# its pass, which a later ask picks up. Exit 142 means the deadline stopped it.
ask() {
  rm -f "$err.stopped"
  set -m
  : > "$err.out"
  ( { { cast check "${elsewhere[@]}" "$@" 2>&1 1>&3 | tee "$err" >&2; exit "${PIPESTATUS[0]}"; } 3>&1 | tee "$err.out"; exit "${PIPESTATUS[0]}"; } ) &
  local pid=$!
  set +m
  ( while kill -0 "$pid" 2>/dev/null; do
      if [ "$(left)" -le 0 ]; then touch "$err.stopped"; kill -TERM -- "-$pid" 2>/dev/null; exit; fi
      sleep 1
    done ) &
  local dog=$!
  wait "$pid"
  local code=$?
  kill "$dog" 2>/dev/null
  wait "$dog" 2>/dev/null
  [ -e "$err.stopped" ] && return 142
  local named p
  named="$(grep -o 'no machine could check.*' "$err" | tail -1)"
  [ -n "$named" ] && tried="$named"
  for p in $(sed -n 's/^✓ \([A-Za-z0-9_-]*\): 0 errors.*/\1/p' "$err.out"); do
    [[ "$passed" == *" $p "* ]] || passed+="$p "
  done
  local said
  said="$(sed -n 's/.*run `cast check \([^`]*\)` again.*/\1/p' "$err" | tail -1)"
  [ -n "$said" ] || said="$(sed -n 's/.*no machine could check \([A-Za-z0-9_ -]*\):.*/\1/p' "$err" | tail -1)"
  known=0
  pending=()
  if [ -n "$said" ] && [[ "$said" =~ ^[A-Za-z0-9_\ -]+$ ]]; then
    known=1
    for p in $said; do
      [[ "$p" == -* ]] && continue
      [[ "$passed" == *" $p "* ]] || pending+=("$p")
    done
  fi
  return "$code"
}
# No room anywhere yet: a later ask may find it. A bare 2 (projects that do not
# resolve, an old cast that never looked elsewhere) would only say the same again.
no_room_yet() {
  case "$1" in
    75|124) return 0 ;;
    2) grep -q 'no machine could check' "$err" ;;
    *) return 1 ;;
  esac
}
stop() {
  echo "flow-check: $1; exiting 2 (Not checked here)${tried:+: $tried}" >&2
  exit 2
}

tries=1
infra_asked=0
ask "$@"
code=$?
while :; do
  [ "$code" -eq 142 ] && stop "cast check had not answered when Verify's hour ran short ($tries asks in $(((SECONDS - began) / 60)) min)"
  if [ "$code" -eq 70 ]; then
    [ "$infra_asked" -eq 1 ] && stop "cast check exited 70 again with no verdict"
    infra_asked=1
    echo "flow-check: cast check exited 70 with no verdict; asking once more" >&2
  elif no_room_yet "$code"; then
    [ "$(left)" -le "$pause_s" ] && stop "no machine had room in $(((SECONDS - began) / 60)) min of waiting ($tries asks, last exit $code)"
    echo "flow-check: cast check exited $code with no verdict (no room yet); asking again in ${pause_s}s, $(($(left) / 60)) min left to wait" >&2
    sleep "$pause_s"
  else
    exit "$code"
  fi
  tries=$((tries + 1))
  kept="${passed# }"
  kept="${kept% }"
  if [ "$known" -eq 1 ] && [ "${#pending[@]}" -eq 0 ]; then
    echo "flow-check: every project the last ask had no verdict for passed on an earlier ask ($kept)" >&2
    exit 0
  fi
  if [ "$known" -eq 1 ]; then
    echo "flow-check: kept the passes of ${kept:-no project}; asking for ${pending[*]}" >&2
    ask "${pending[@]}"
  else
    ask "$@"
  fi
  code=$?
done
