#!/bin/bash
# The disk report on the production host (README.md, "How full the disks are"). Run in the directory that holds these files:
#
#   sudo ./disk-report.sh install   put it in place, send one value, start the timer
#   sudo ./disk-report.sh check     print the value without sending it, and when the timer last ran
#   sudo ./disk-report.sh remove    take it out again
#
# Each is safe to run twice. Nothing but these three files is written, and no other service is touched.
set -euo pipefail
cd "$(dirname "$0")"
NAME=codecast-disk-report LIB=/usr/local/lib/codecast-disk-report UNITS=/etc/systemd/system

stop() { echo "STOPPED: $*" >&2; exit 1; }
# The value as a user without rights sees it.
value() { setpriv --reuid=65534 --regid=65534 --clear-groups /usr/bin/python3 -I -B - --print <disk-report.py; }

take_out() {
  systemctl disable --now $NAME.timer 2>/dev/null || true
  systemctl stop $NAME.service 2>/dev/null || true
  rm -f $UNITS/$NAME.service $UNITS/$NAME.timer $LIB/disk-report.py
  [ ! -d $LIB ] || rmdir $LIB
  # An empty directory systemd makes for the run; versions before 255 leave it behind.
  rmdir /run/systemd/propagate/$NAME.service 2>/dev/null || true
  systemctl daemon-reload
  systemctl reset-failed $NAME.service $NAME.timer 2>/dev/null || true
}

install_it() {
  value || stop "the value cannot be read here. Nothing was changed"
  install -d -m 755 $LIB
  install -m 644 disk-report.py $LIB/disk-report.py
  install -m 644 $NAME.service $NAME.timer $UNITS/
  systemd-analyze verify $UNITS/$NAME.service $UNITS/$NAME.timer || { take_out; stop "systemd refuses the units. Everything was taken out again"; }
  systemctl daemon-reload
  # The first value goes out now, so a report that cannot be sent shows here and not an hour later.
  systemctl start $NAME.service || { journalctl -u $NAME.service -n 20 --no-pager -o cat >&2; take_out; stop "the first report failed. Everything was taken out again"; }
  systemctl enable --now $NAME.timer
  echo "Installed: one value sent, the next at $(systemctl show -P NextElapseUSecRealtime $NAME.timer)"
}

check() {
  value
  if [ -e $UNITS/$NAME.timer ]; then
    echo "timer $(systemctl is-active $NAME.timer || true), last run $(systemctl show -P ExecMainExitTimestamp $NAME.service) ($(systemctl show -P Result $NAME.service)), next $(systemctl show -P NextElapseUSecRealtime $NAME.timer)"
  else echo "not installed"; fi
}

remove() {
  take_out
  for f in $LIB $UNITS/$NAME.service $UNITS/$NAME.timer $UNITS/timers.target.wants/$NAME.timer; do [ ! -e "$f" ] && [ ! -L "$f" ] || stop "$f is still there"; done
  echo "Removed. Only its lines in the system journal stay, until the journal drops them"
}

[ "$(id -u)" = 0 ] || stop "run this with sudo"
case ${1:-} in install) install_it ;; check | remove) "$1" ;; *) echo "say install, check or remove" >&2; exit 2 ;; esac
