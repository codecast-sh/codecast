#!/bin/bash
# The four alarms on the disk report (README.md, "How full the disks are"). Run from any machine signed in to codecast,
# once the first value has arrived: until then the one on silence rings.
#
#   ./alarms.sh add     make those that do not exist yet
#   ./alarms.sh try     ask the same questions of made-up reports; stores nothing
set -euo pipefail
SOURCE=codecast-posthog
REAL="(select timestamp, toFloat(properties.srv_size_bytes) as size, toFloat(properties.srv_free_bytes) as free, toFloat(properties.root_free_percent) as root_percent from events where event = 'server_disk' and properties.host = 'convex-prod' and timestamp > now() - interval 7 day)"

# An absolute figure, so that it still fits a larger disk: the backup refuses to run under 800 GiB free.
free_gib() { echo "select round(argMax(free, timestamp) / 1073741824) from $1"; }
root_percent() { echo "select round(argMax(root_percent, timestamp), 1) from $1"; }
# Used space, not free space, so a disk made larger does not hide the growth. 9999: it does not grow, or less than a day is known.
days_left() {
  echo "select if(hours < 24 or grown <= 0, 9999, round(left_now / (grown / hours * 24), 1)) from (select argMax(free, timestamp) as left_now, argMax(size - free, timestamp) - argMin(size - free, timestamp) as grown, dateDiff('hour', min(timestamp), max(timestamp)) as hours from $1 where timestamp > now() - interval 3 day)"
}
silent_minutes() { echo "select if(count() = 0, 10080, dateDiff('minute', max(timestamp), now())) from $1"; }

FREE='Production disk: free space on /srv'
DAYS='Production disk: days until /srv is full (9999: not growing)'
ROOT='Production disk: free space on the root disk'
SILENT='Production disk: minutes since the last report'

add() {
  local have name; have=$(cast metrics ls)
  make() { name=$1; shift; if grep -qF "$name" <<<"$have"; then echo "exists: $name"; else cast metrics add "$name" --source $SOURCE --every 15m "$@"; fi; }
  make "$FREE" --hogql "$(free_gib "$REAL")" --below 1300 --unit ' GiB'
  make "$DAYS" --hogql "$(days_left "$REAL")" --below 10 --unit ' days'
  make "$ROOT" --hogql "$(root_percent "$REAL")" --below 15 --unit %
  make "$SILENT" --hogql "$(silent_minutes "$REAL")" --above 60 --unit ' min'
}

# rows "<hours ago>,<size>,<free>" ...   the root disk always has 40 percent free
rows() {
  local r out=""; for r in "$@"; do IFS=, read -r h s f <<<"$r"; out+="${out:+, }tuple($h, $s, $f)"; done
  echo "(select now() - toIntervalMinute(toInt(r.1 * 60)) as timestamp, toFloat(r.2) as size, toFloat(r.3) as free, 40.0 as root_percent from (select arrayJoin([$out]) as r))"
}
expect() { # <what> <wanted> <query>
  local got; got=$(cast metrics query "$3" --source $SOURCE | tail -1)
  if [ "$got" = "$2" ] || [ "$got" = "$2.0" ]; then echo "ok    $1: $got"; else echo "WRONG $1: $got, wanted $2"; FAILED=1; fi
}
try() {
  FAILED=0
  expect "the newest report counts" 1300 "$(free_gib "$(rows 5,4398046511104,1500000000000 0,4398046511104,1395864371200)")"
  expect "the root disk" 40 "$(root_percent "$(rows 0,4000,800)")"
  expect "60 a day into 600 free" 10 "$(days_left "$(rows 48,4000,720 24,4000,660 0,4000,600)")"
  expect "growth older than three days does not count" 20 "$(days_left "$(rows 120,4000,2000 48,4000,660 0,4000,600)")"
  expect "a disk made larger still grows" 26.7 "$(days_left "$(rows 48,4000,720 24,5000,1660 0,5000,1600)")"
  expect "it shrank" 9999 "$(days_left "$(rows 48,4000,600 0,4000,700)")"
  expect "only an hour is known" 9999 "$(days_left "$(rows 1,4000,700 0,4000,600)")"
  expect "the last report is 90 minutes old" 90 "$(silent_minutes "$(rows 5,4000,700 1.5,4000,600)")"
  expect "no report in a week" 10080 "$(silent_minutes "$REAL")"
  return $FAILED
}
case ${1:-} in add | try) "$1" ;; *) echo "say add or try" >&2; exit 2 ;; esac
