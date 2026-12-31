#!/usr/bin/env bash
# The change flow's Check for codecast: workspace.toml's [verify] command, run
# by `cast ws check` in the change's worktree. It runs `cast check` and keeps
# its verdict: 0 clean, 1 type errors (the change's), 2 no machine could judge
# it (Check stops as "Not checked here"). No other exit is a verdict, so none leaves here: a session was handed a check
# that had been killed as a failure to fix (three Ship runs, Dec 22).
# A cast that knows --elsewhere (ct-112974) sends what this machine has no room
# for to a host that has it (`cast run hosts`), and that host's verdict is the
# answer. An older cast would read the flag as an unknown option and exit 1, a
# type error that is not there, so the flag goes only to a cast whose help
# names it.
# No room is not a verdict, so it waits for one (ct-113748): an exit that says
# no machine had room yet (75: a queue stayed full; 124: the pass outlived the
# wait; 2 naming every machine tried) is asked again after a pause, and so is
# a cast check something killed. The pause counts from the start of the ask: one
# that waited its minutes in the queue asks again at once, since a slot that
# frees while nobody asks for it goes to whoever is next in line (ct-119430). Between asks this script's own process
# holds its place there (CAST_QUEUE_HOLDER, checkPlaces.ts), until it ends. 70 (a watcher died, bun or tsc missing) and
# any exit not named here get one more ask only: waiting does not install a
# tool. A watcher that ran out of heap is asked again as cast check's
# hint says, with the raised cap and --fresh. Asks stop at FLOW_CHECK_WAIT_S, inside
# the station's own timeout (an hour, and 3 in codecast's change flow): an ask
# still running then is stopped here, since a Verify the runner kills exits
# 124 and reads as a failed check. Then it ends as 2, and the stop's last line
# repeats which machines the last ask tried, kept from its stderr as it streams.
# A program too big for every machine even when empty (cast check's `cast: no fit:` line) stops it at once, with what it
# needs beside what each has: no wait mends that. One that is only squeezed out now is waited for.
# A project that passed stays passed: the tree does not change inside Verify, so
# the next ask names only the projects still without a verdict. Asking for all of
# them again let cast check stop this tree's idle watchers that had passed, to
# make room for the rest, and rebuild them on the next ask: every project passed
# at some point and the hour still ran out (ct-112332).
# While it only waits, the file FLOW_CHECK_QUEUED names is there, kept here between asks and by cast check inside one
# (stationQueue.ts): the flow takes it to stop a check whose answer it no longer needs (ct-116989). Each side takes the
# file away before it goes on, and only one can, so a check that has started is never stopped for that. A pass that
# outlived its ask compiles on for the next one, so no mark is up while one does. Every ask reads this machine's passes
# again (cast check's `cast: still running:` line). Nothing reads a host's again, so one named on `cast: still running on
# a host:` counts until its project passes. A killed ask said neither: a pass may run here until the next ask has looked,
# and what it had sent to a host counts as left there.
wait_s="${FLOW_CHECK_WAIT_S:-3500}"
pause_s="${FLOW_CHECK_PAUSE_S:-60}"
elsewhere=()
cast check --help 2>/dev/null | grep -q -- "--elsewhere" && elsewhere=(--elsewhere)
err="$(mktemp "${TMPDIR:-/tmp}/flow-check.XXXXXX")"
trap 'rm -f "$err" "$err.out" "$err.stopped"' EXIT
# The projects that have passed so far, and the ones the last ask gave no
# verdict, less those: cast check names every one of them on its `cast:
# unjudged:` line (its hint names only the worst kind, so it is never read for
# this). When an ask has no such line (one the deadline stopped, a cast from
# before the line), the next ask is the same as the first.
passed=" "
pending=()
known=0
# The machines the last finished ask tried: an ask the deadline stops has not
# named them yet, and its tee has already emptied $err.
tried=""
# The hosts cast check registered on this machine for the asks (hosts/adopt.ts): repeated at the end, since a run record
# keeps only the two ends of a long output.
adopted=""
say_adopted() { [ -n "$adopted" ] && printf '%s\n' "$adopted" >&2; }
# Who held this machine's full typecheck queue at the last ask that found it full (checkElsewhere.ts), kept the same way.
held=""
# Set for the one more ask after a 70 whose watcher died of a full heap: cast check's own hint raises the cap and
# starts that watcher from the files alone. Asking again as before restarted it with the same cap from the pass that
# had just filled it, and it died again: two Ship runs stopped so on Dec 20 (web, codecast-linux-mbp2-offload).
fresh=()
began=$SECONDS
left() { echo $((wait_s - (SECONDS - began))); }
# The projects some ask left compiling on a host.
on_host=""
# Whether the last ask was killed.
cut_short=0
# Whether a pass may still be compiling: here after the last ask, or on a host since any ask.
still_running() {
  local p
  [ "$cut_short" -eq 1 ] && return 0
  grep -q '^cast: still running: ' "$err" && return 0
  for p in $on_host; do [[ "$passed" == *" $p "* ]] || return 0; done
  return 1
}
# One ask, in a process group of its own so the deadline can stop all of it
# (cast check, the cast run it sent to a host, tee). A watcher it started keeps
# its pass, which a later ask picks up. Exit 142 means the deadline stopped it.
ask() {
  rm -f "$err.stopped"
  # Read before the ask empties $err.
  local mark="${FLOW_CHECK_QUEUED:-}"
  still_running && mark=""
  set -m
  : > "$err.out"
  ( { { CAST_QUEUE_MARK="$mark" CAST_QUEUE_PASSED="$passed" CAST_QUEUE_STAY_FIRST=1 CAST_QUEUE_HOLDER=$$ cast check "${elsewhere[@]}" "${fresh[@]}" "$@" 2>&1 1>&3 | tee "$err" >&2; exit "${PIPESTATUS[0]}"; } 3>&1 | tee "$err.out"; exit "${PIPESTATUS[0]}"; } ) &
  local pid=$!
  set +m
  ( while kill -0 "$pid" 2>/dev/null; do
      if [ "$(left)" -le 0 ]; then touch "$err.stopped"; kill -TERM -- "-$pid" 2>/dev/null; exit; fi
      sleep 1
    done ) &
  local dog=$!
  # Apart from the deadline's watch, which a slow post must not hold up.
  ( on_page=""
    while kill -0 "$pid" 2>/dev/null; do
      say_first
      sleep 1
    done ) &
  local page=$!
  wait "$pid"
  local code=$?
  kill "$dog" "$page" 2>/dev/null
  wait "$dog" "$page" 2>/dev/null
  local new
  new="$(grep '^cast: adopted: ' "$err")"
  [ -n "$new" ] && adopted+="${adopted:+$'\n'}$new"
  new="$(grep -o 'typecheck queue held by .*' "$err" | tail -1)"
  [ -n "$new" ] && held="$new"
  [ -e "$err.stopped" ] && return 142
  local named p
  named="$(grep -o 'no machine could check.*' "$err" | tail -1)"
  [ -n "$named" ] && tried="$named"
  for p in $(sed -n 's/^✓ \([A-Za-z0-9_.-]*\): 0 errors.*/\1/p' "$err.out"); do
    [[ "$passed" == *" $p "* ]] || passed+="$p "
  done
  on_host+=" $(sed -n 's/^cast: still running on a host: //p' "$err" | tr '\n' ' ')"
  cut_short=0
  if [ "$code" -gt 128 ]; then
    cut_short=1
    on_host+=" $(sed -n 's/.*checking \([A-Za-z0-9_. -]*\) on .*, since this machine gave it no verdict.*/\1/p' "$err" | tr '\n' ' ')"
    # One killed in a queue leaves its mark behind.
    [ -z "$mark" ] || rm -f "$mark"
  fi
  local said
  said="$(sed -n 's/^cast: unjudged: //p' "$err" | tail -1)"
  known=0
  pending=()
  if [ -n "$said" ] && [[ "$said" =~ ^[A-Za-z0-9_.\ -]+$ ]]; then
    known=1
    for p in $said; do
      [[ "$passed" == *" $p "* ]] || pending+=("$p")
    done
  fi
  return "$code"
}
# No room anywhere yet: a later ask may find it. A bare 2 (projects that do not
# resolve, an old cast that never looked elsewhere) would only say the same again. 129, 130, 137 and 143 are a cast check
# stopped by a signal: by the kernel or earlyoom for memory, or by someone clearing processes.
no_room_yet() {
  case "$1" in
    75|124|129|130|137|143) return 0 ;;
    2) grep -q 'no machine could check' "$err" ;;
    *) return 1 ;;
  esac
}
# The last line is what the stop shows, cut at 400 characters (runFailure.ts outputSummary): all else goes before it.
stop() {
  [ -n "$held" ] && echo "flow-check: $held" >&2
  say_adopted
  echo "flow-check: $1" >&2
  exit 2
}
# Out of time: the projects, the wait, then each machine tried with its reason, and what to do. An ask the deadline cut
# off (142) gave no reasons, so the ones shown are the ask's before it, and the stop says so: a retry with the raised
# heap that ran out of time read as the heap death it was already mending.
out_of_time() {
  local cut="" before=""
  if [ "$code" -eq 142 ]; then
    before="earlier, "
    cut=", the last still running"
    [ "$tries" -eq 1 ] && cut=", still running"
    [ "${#fresh[@]}" -gt 0 ] && cut=", the last, with tsc's heap raised, still running"
  fi
  local took="in $(((SECONDS - began) / 60)) min ($tries ask$([ "$tries" -eq 1 ] || echo s)$cut)"
  # The machines in $tried are an earlier ask's: what ended the last one was the kill.
  [ "$last_killed" -eq 1 ] && stop "could not check $took: something on this machine kept killing cast check ($(killed_times))"
  local rest="${tried#no machine could check }"
  [ -n "$tried" ] && stop "could not check ${rest%%: *} $took: $before${rest#*: }"
  stop "could not check $took: cast check gave no verdict"
}

# How long it has waited for room: from the end of the first ask no machine had room for. The run record keeps it (the
# station's line while it waits, and the last line of its output), so a wait reads as one and not as a slow check.
waiting_since=""
# A killed ask is no wait for room, so it is counted and told apart.
killed=0
last_killed=0
killed_times() { echo "$killed time$([ "$killed" -eq 1 ] || echo s)"; }
waited() {
  [ "$killed" -gt 0 ] && echo "cast check was killed $(killed_times) and asked again"
  [ -n "$waiting_since" ] && echo "waited $(((SECONDS - waiting_since) / 60)) min for a machine with room to typecheck ($tries asks)"
}
# The line on the run's page while it waits. Asked for by the flow (FLOW_CHECK_STATION), and never worth failing over:
# an older cast has no such command. In the foreground, so none lands after the station has ended.
say_waiting() {
  [ -n "${FLOW_CHECK_STATION:-}" ] || return 0
  local machines="${tried#no machine could check }"
  local line="Waiting for a machine with room to typecheck: none after $(((SECONDS - began) / 60)) min and $tries ask$([ "$tries" -eq 1 ] || echo s); it asks for up to $((wait_s / 60)) min${tried:+. ${machines%%. *}}"
  [ "$last_killed" -eq 1 ] && line="Something on this machine killed the typecheck ($(killed_times)); asking again, for up to $((wait_s / 60)) min"
  # shellcheck disable=SC2086
  cast flow waiting $FLOW_CHECK_STATION "$line" >/dev/null 2>&1 || true
}

# While an ask runs: that it stands first in line, where it can wait minutes with nothing else to show, and where it went
# from there: a pass here (its own, or one another ask started), or another machine once the wait here is over. It reads what cast check last said of it
# (checkCapacity.ts, checkBun.ts, checkCommand.ts, checkElsewhere.ts). The trap gives a post
# 5 s to finish when the ask ends meanwhile, and then stops it, so none lands after the station has ended.
say_first() {
  [ -n "${FLOW_CHECK_STATION:-}" ] || return 0
  local now line=""
  now="$(grep -oE 'queued: (waiting for [0-9]+ (cold build|bun check run)|[0-9]+ asks? ahead|the machine has less memory)|queued for (memory|the [0-9]+ typecheck slot|typecheck memory)|(sharing|waiting for) the [A-Za-z0-9_.-]+ (bun check|typecheck pass)( already running on an earlier tree)?|starting the [A-Za-z0-9_.-]+ typecheck watcher|running bun check for [A-Za-z0-9_.-]+|[A-Za-z0-9_.-]+ got no answer here|checking .+ on .+, since this machine gave it no verdict' "$err" | tail -1)"
  case "$now" in
    "queued: waiting"*) now=first; line="First in line, waiting for the running check to finish" ;;
    "queued for "*|"queued: the machine "*) now=first-room; line="First in line, waiting for room on this machine" ;;
    *" already running on an earlier tree") now=earlier; line="Waiting for a check of an earlier version to finish" ;;
    # A pass another ask started, which this one joined.
    "sharing the "*|"waiting for the "*) now="${now#* the }"; now="${now%% *}"; line="Checking $now" ;;
    "starting the "*) now="${now#starting the }"; now="${now%% *}"; line="Checking $now" ;;
    "running bun check for "*) now="${now#running bun check for }"; line="Checking $now" ;;
    "checking "*) now="${now#checking }"; now="${now% (*}"; line="Checking $now" ;;
    *" got no answer here") now=elsewhere; line="No answer from this machine, looking for another" ;;
    "") return 0 ;;
    *) line="Waiting in line for this machine's typecheck" ;;
  esac
  [ "$now" = "$on_page" ] && return 0
  # Only what stood first has something to take back.
  if [[ "$now" == first* ]] || [ -n "$on_page" ]; then
    local post="" waits
    trap 'for waits in 1 2 3 4 5; do kill -0 "$post" 2>/dev/null || exit 0; sleep 1; done; kill "$post" 2>/dev/null; exit 0' TERM
    # shellcheck disable=SC2086
    cast flow waiting $FLOW_CHECK_STATION "$line" >/dev/null 2>&1 &
    post=$!
    wait "$post"
    trap - TERM
    on_page="$now"
  fi
}

# The pause before the next ask: what is left of pause_s since the last one began, and at least a second of it.
pause_left() {
  local rest=$((pause_s - (SECONDS - asked_at)))
  [ "$rest" -lt 1 ] && rest=$((pause_s > 0))
  echo "$rest"
}

tries=1
infra_asked=0
asked_at=$SECONDS
ask "$@"
code=$?
while :; do
  last_killed=0
  [ "$code" -eq 142 ] && out_of_time
  fresh=()
  if no_room_yet "$code"; then
    [ "$code" -gt 128 ] && last_killed=1 && killed=$((killed + 1))
    grep -q '^cast: no fit: ' "$err" && out_of_time
    pause="$(pause_left)"
    [ "$(left)" -le "$pause" ] && out_of_time
    why="no room yet"
    [ "$last_killed" -eq 1 ] && why="it was killed"
    echo "flow-check: cast check exited $code with no verdict ($why); asking again in ${pause}s, $(($(left) / 60)) min left to wait" >&2
    [ "$last_killed" -eq 1 ] || [ -n "$waiting_since" ] || waiting_since=$SECONDS
    say_waiting
    # The mark is renamed into place, so whoever takes it reads it whole. One that cannot be written only means the
    # check is waited for; one that was written and is gone was taken.
    marked=""
    if [ -n "${FLOW_CHECK_QUEUED:-}" ] && ! still_running; then
      if { printf 'typecheck\n%s\n' "$passed" > "$FLOW_CHECK_QUEUED.new" && mv -f "$FLOW_CHECK_QUEUED.new" "$FLOW_CHECK_QUEUED"; } 2>/dev/null; then marked=1; else rm -f "$FLOW_CHECK_QUEUED.new"; fi
    fi
    sleep "$pause"
    if [ -n "$marked" ] && ! rm "$FLOW_CHECK_QUEUED" 2>/dev/null && [ ! -e "$FLOW_CHECK_QUEUED" ]; then
      stop "stopped while it waited for a machine with room"
    fi
  elif [ "$code" -gt 2 ]; then
    # The stop says what cast check said to do: "exited 70" alone sent a person hunting for the reason.
    hint="$(grep -o 'cast: hint: .*' "$err" | tail -1)"
    # A hint that names the machines tried is what stop already repeats from $tried.
    [[ "$hint" == *"no machine could check"* ]] && hint=""
    [ "$infra_asked" -eq 1 ] && waited >&2
    [ "$infra_asked" -eq 1 ] && stop "cast check exited $code again with no verdict${hint:+ (${hint#cast: hint: })}; exiting 2 (Not checked here)${tried:+: $tried}"
    infra_asked=1
    heap="$(grep -o 'NODE_OPTIONS=--max-old-space-size=[0-9]*' "$err" | tail -1)"
    if [ -n "$heap" ]; then
      export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }${heap#NODE_OPTIONS=}"
      fresh=(--fresh)
      echo "flow-check: cast check exited 70: a watcher ran out of heap; asking once more with ${heap#NODE_OPTIONS=} --fresh, as its hint says" >&2
    else
      echo "flow-check: cast check exited $code with no verdict; asking once more" >&2
    fi
  else
    say_adopted
    waited
    exit "$code"
  fi
  tries=$((tries + 1))
  asked_at=$SECONDS
  kept="${passed# }"
  kept="${kept% }"
  if [ "$known" -eq 1 ] && [ "${#pending[@]}" -eq 0 ]; then
    echo "flow-check: every project the last ask had no verdict for passed on an earlier ask ($kept)" >&2
    say_adopted
    waited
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
