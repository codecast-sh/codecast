#!/bin/bash
# ct-120897: runs ct-120897-run.sh and goes on after each stop for load, once the load is under START_LOAD, until END_UTC.
#   ACCOUNT=<name> TREE=<checkout> START_UTC=hhmm END_UTC=hhmm START_LOAD=18 MAX_LOAD=23 nice -n 10 bash ct-120897-loop.sh
RUN=$(cd "$(dirname "$0")" && pwd)/ct-120897-run.sh
END=${END_UTC:-2330}
START_LOAD=${START_LOAD:-11}
while :; do
  while [ "$(cut -d. -f1 /proc/loadavg)" -ge "$START_LOAD" ]; do
    [ "$(date -u +%H%M)" -lt "$END" ] || { echo "LOOP ENDED: out of time, load $(cut -d' ' -f1 /proc/loadavg)"; exit 1; }
    sleep 30
  done
  bash "$RUN"; code=$?
  [ "$code" -eq 75 ] || { echo "LOOP ENDED: exit $code"; exit "$code"; }
  sleep 60
done
