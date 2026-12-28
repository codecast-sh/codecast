#!/bin/bash
# ct-120897: the review-note evals on Codecast Worker 2, old review prompt against the new one.
# Tue Dec 29, 22:00 to 23:55 UTC. Started as a file: nice -n 10 bash ct-120897-run.sh
# Reads the ten old cases through links, writes only under $OWN, and goes on where it stopped when run again.
set -u
BEFORE=081ea28131a22a3ede2eb1fcaebad89123333747
AFTER=e82e1e1e0941b2bfbac68cc4f763fa821aafc9c8
END_UTC=2355
MAX_LOAD=14
MAX_5H=80
ACCOUNT=pool-claude-2
TREE=$HOME/src/codecast/.codecast/worktrees/change-ct-118702
HOME_BRANCH=codecast/ship-117092-devices
SHARED=$HOME/.local/share/codecast/evals
OWN=/var/tmp/ct-120897-evals
LOG=$OWN/run.log
STOP=$OWN/STOP
OLD="4d666bbf-69e5-4cc7-ab0d-b0a4767836a5:212e3e2fb634 ce620aaf-4489-4ae9-9b6c-8bef44ea6c91:fccf180b1782 59bf569b-62aa-4027-8f18-73c512857e9c:5ffb3719cff4 367b6e18-4bc3-4694-b541-e336980a74aa:f34910f05353 c7cc16c4-3778-4a0c-9fb0-971926c9bfb4:f4b7cf203810 11ac1475-0282-4f33-a976-d3835abf8f73:9abe89a2f014 6018c2c9-e4ac-4a01-9a2b-9f42c57199d3:bf309b17afe8 18f22907-ac86-46e4-a54c-1f86e05efc71:231d9fc3876f ba9434b1-9ca6-49a5-bcb1-3a093add96ec:b13140dc7c21 cdeaa154-44b0-4998-aa5c-5564eb9dd219:ecc3dfc89d0d"
REAL="jx71t5ah5n6xgwnrxjxteyrx5d8mz58j:42 jx73rap96nkgvvab83qt6svde18mzatc:37 jx7d0527f2ztvcrxh14r7av6c18myad9:47 jx747x928baxavhbehkah7103d8mzfd7:59"

say() { echo "$(date -u +%H:%M:%S) $*" | tee -a "$LOG"; }
die() { say "STOPPED: $*"; exit 1; }
originals() { for c in $OLD; do for f in "$SHARED/freezes/${c%%:*}.json" "$SHARED/snapshots/review-note/${c##*:}.json"; do stat -c '%n %s %y %i' "$f" || echo "missing $f"; done; done; }
same() { originals | cmp -s - "$OWN/originals.before"; }
# The five-hour window's percent. An account that has not opened one lists none and counts as 0; a reading that is
# missing or older than 30 minutes counts as 100, so not knowing stops the run.
used() { cast usage --json 2>/dev/null | python3 -c '
import json,sys,time
try:
    a=json.load(sys.stdin)["active"]
    if time.time()*1000-a["fetched_at"]>30*60000 or not a["windows"]: raise ValueError
    print(int(max([x["percent"] for x in a["windows"] if "5h" in x["label"]] or [0])))
except Exception: print(100)'; }
active() { cast usage --json 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["active"]["name"])' 2>/dev/null; }
over() { # why the run must stop now, or nothing
  local now load u
  now=$(date -u +%H%M); [ "$now" -ge "$END_UTC" ] || [ "$now" -lt 2200 ] && { echo "outside 22:00 to 23:55 UTC"; return; }
  same || { echo "an original case changed"; return; }
  grep -qiE "usage limit|limit reached|hit your .*limit" "$OWN"/check-*.log 2>/dev/null && { echo "a usage limit was hit"; return; }
  load=$(cut -d. -f1 /proc/loadavg); [ "$load" -ge "$MAX_LOAD" ] && { echo "load is $load"; return; }
  [ "$(active)" = "$ACCOUNT" ] || { echo "the active account is not $ACCOUNT"; return; }
  u=$(used); [ "$u" -ge "$MAX_5H" ] && echo "the five-hour window is at $u percent or unreadable"
}
watch_run() { while sleep 30; do why=$(over); [ -n "$why" ] && { say "stop: $why"; echo "$why" > "$STOP"; return; }; done; }

[ "$(hostname)" != MacBook-Pro-182 ] || { echo "never on the Main Mac"; exit 1; }
umask 077; mkdir -p "$OWN/freezes" "$OWN/snapshots/review-note"; chmod 700 "$OWN"
rm -f "$STOP"; for f in "$OWN"/check-*.log; do [ -e "$f" ] && mv "$f" "$f.$(date +%s).old"; done
[ -e "$OWN/originals.before" ] || originals > "$OWN/originals.before"
grep -q '^missing' "$OWN/originals.before" && die "an original case is missing"
why=$(over); [ -z "$why" ] || die "$why"
cd "$TREE" || exit 1
[ -z "$(git status --porcelain)" ] || die "the checkout is not clean"
[ "$(git branch --show-current)" = "$HOME_BRANCH" ] || die "the checkout is not on $HOME_BRANCH"
WATCH=; back() { [ -n "$WATCH" ] && kill "$WATCH" 2>/dev/null; cd "$TREE" && git switch -q "$HOME_BRANCH"; say "checkout on $(git branch --show-current), $(git status --porcelain | wc -l) changed files; originals $(same && echo unchanged || echo CHANGED)"; }
trap back EXIT; trap 'exit 1' INT TERM
git fetch -q origin codecast/review-cleanups codecast/review-cleanups-before || die "fetch failed"

for c in $OLD; do
  ln -sfn "$SHARED/freezes/${c%%:*}.json" "$OWN/freezes/${c%%:*}.json"
  ln -sfn "$SHARED/snapshots/review-note/${c##*:}.json" "$OWN/snapshots/review-note/${c##*:}.json"
done
export CODECAST_EVALS_HOME="$OWN" CODECAST_EVALS_ANTHROPIC_KEY=none
unset EVALS_HOME CODECAST_EVALS_ACCOUNT

# The real reviews of ct-120859, frozen once, from the old prompt's tree.
git switch -q --detach "$BEFORE" || die "cannot switch to the old prompt"
for r in $REAL; do
  grep -q "^$r " "$OWN/real.txt" 2>/dev/null && continue
  id=$(./evals freeze create "review-note@$r" --name "review-note ci marks ${r##*:}" --json 2>>"$LOG" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("freeze",d)["id"])') || die "could not freeze $r"
  echo "$r $id" >> "$OWN/real.txt"
done
[ "$(wc -l < "$OWN/real.txt")" -eq 4 ] || die "not all four real reviews are frozen"
same || die "an original case changed while freezing"
MADE=$(grep -l '"surface": "review-note"' packages/evals/freezes/*.json | xargs -n1 basename | sed 's/\.json$//')
[ "$(echo "$MADE" | wc -l)" -eq 11 ] || die "expected eleven made-up cases"
NEW="c7cc16c4-3778-4a0c-9fb0-971926c9bfb4 $MADE $(cut -d' ' -f2 "$OWN/real.txt")"
GUARDS=$(for c in $OLD; do echo "${c%%:*}"; done | grep -v '^c7cc16c4')

check() { # check <name> <commit> <reps> <batch> <against or -> <ids...>
  local name=$1 commit=$2 reps=$3 batch=$4 against=$5 code left; shift 5
  [ -e "$STOP" ] && die "$(cat "$STOP")"
  git switch -q --detach "$commit" || die "cannot switch to $commit"
  left=$(( ($(date -u -d "$(date -u +%F) 23:55" +%s) - $(date -u +%s)) / 60 )); [ "$left" -gt 2 ] || die "no time left"
  local args=(check review-note --reps "$reps" --budget 60 --batch "$batch" --no-state --parallel 3 --stop-file "$STOP" --max-minutes "$left")
  [ "$against" = - ] || args+=(--against "$against"); for id in "$@"; do args+=(--freeze "$id"); done
  say "$name: start, $# cases"; ./evals "${args[@]}" > "$OWN/check-$name.log" 2>&1; code=$?
  say "$name: exit $code"; tail -25 "$OWN/check-$name.log" | tee -a "$LOG"
  same || die "an original case changed during $name"
  grep -q "its snapshot is not on this machine" "$OWN/check-$name.log" && die "$name skipped a case"
  [ -e "$STOP" ] && die "$(cat "$STOP")"
  [ "$code" -ne 3 ] || die "$name stopped before its end"
}
watch_run & WATCH=$!
[ -e "$OWN/smoke.ok" ] || { check smoke "$BEFORE" 1 ct-120897-smoke - 4d666bbf-69e5-4cc7-ab0d-b0a4767836a5; [ -n "$(ls -A "$OWN/runs" 2>/dev/null)" ] && ! grep -qiE "crash|refused" "$OWN/check-smoke.log" || die "the first case did not run cleanly"; touch "$OWN/smoke.ok"; }
check new-before "$BEFORE" 5 ct-120897-before - $NEW
check new-after "$AFTER" 5 ct-120897-after ct-120897-before $NEW
check guards-before "$BEFORE" 5 ct-120897-before - $GUARDS
check guards-after "$AFTER" 5 ct-120897-after ct-120897-before $GUARDS
say "ALL DONE"
