#!/bin/bash
# Reads only. For the night of a switch, run as root on the production host from the watching machine:
#
#   ssh convex-prod 'sudo bash -s load' < readings.sh     one line of averages over a minute (WATCH.md holds the limits)
#   ssh convex-prod 'sudo bash -s backup' < readings.sh   ends BACKUP OK when the newest one is complete and opens
set -uo pipefail
SECS=${SECS:-60} METRICS=${METRICS:-http://127.0.0.1:3210/metrics}

counters() {
  local pg disk metrics
  metrics=$(curl -sf -m 10 "$METRICS") && [[ $metrics == *document_retention_scanned* ]] || return 1 # never zeros: they would look like a quick backend
  pg=$(docker ps -q --no-trunc --filter name=^postgres$)
  disk=$(lsblk -no MAJ:MIN "$(findmnt -no SOURCE /srv)" | tr -d ' ' | head -1)
  awk '/^cpu /{print "idle", $5+$6; print "all", $2+$3+$4+$5+$6+$7+$8+$9}' /proc/stat
  awk '/^usage_usec/{print "pg", $2}' "/sys/fs/cgroup/system.slice/docker-$pg.scope/cpu.stat"
  awk -v d="$disk" '$1":"$2==d{print "wr", $10*512; print "wrms", $11; print "wrn", $8}' /proc/diskstats
  # every series of a name added up; the names carry the backend's own prefix
  awk '!/^#/{k=$1; sub(/\{.*/,"",k); sub(/^convex_local_backend_/,"",k); s[k]+=$NF} END{
    print "qs", s["postgres_query_index_sql_execute_seconds_sum"]+0; print "qn", s["postgres_query_index_sql_execute_seconds_count"]+0
    print "scan", s["document_retention_scanned_document_total"]+0; print "write", s["index_retention_scanned_document_total"]+0}' OFMT=%.6f CONVFMT=%.6f <<<"$metrics"
}

load() {
  local a b
  a=$(counters) && sleep "$SECS" && b=$(counters) || { echo "$(date -u +%H:%MZ) no reading: /metrics did not answer"; exit 1; }
  { sed 's/^/a /' <<<"$a"; sed 's/^/b /' <<<"$b"; } | awk -v t="$SECS" -v at="$(date -u +%H:%MZ)" '
    $1=="a"{a[$2]=$3} $1=="b"{d[$2]=$3-a[$2]}
    function per(x,y){return y>0?x/y:0}
    END{if (d["qn"]<0) {print at, "no reading: the backend restarted meanwhile"; exit 1}
      printf "%s query %.2f ms (%d/s) | server CPU %.0f%% | Postgres %.1f cores | /srv writes %.0f MB/s, %.2f ms each | clean-up %d/s, new rows %d/s\n",
      at, 1000*per(d["qs"],d["qn"]), d["qn"]/t, 100*(1-per(d["idle"],d["all"])), d["pg"]/1e6/t, d["wr"]/1e6/t, per(d["wrms"],d["wrn"]), d["scan"]/t, d["write"]/t}'
}

# The credentials stay in the backup's own container.
backup() {
  docker run --rm -i --env-file /srv/pg-backup/.env --entrypoint bash codecast/pg-backup -s <<'E'
set -euo pipefail
r2=(--endpoint-url "$R2_ENDPOINT") all=s3://$R2_BUCKET/backups/
last=$(aws s3 ls "$all" "${r2[@]}" | awk '{print $NF}' | grep '^pg-codecast-.*/$' | sort | tail -1)
done=$(aws s3 cp "$all${last}COMPLETE" - "${r2[@]}") || { echo "BACKUP NOT OK: $last has no COMPLETE"; exit 1; }
echo "$last $done"
stored=$(aws s3 ls --recursive --summarize "$all$last" "${r2[@]}" | awk '/Total Size/{print $3}')
bytes=$(sed 's/.*bytes=\([0-9]*\).*/\1/' <<<"$done")
# `bytes` also counts the staging directory itself, a few MB at most
[ "$stored" -ge $((bytes - 10000000)) ] || { echo "BACKUP NOT OK: $stored bytes stored, $bytes dumped"; exit 1; }
# Open its table of contents, then unpack one small table for real.
mkdir /tmp/b; aws s3 cp --only-show-errors "$all${last}toc.dat" /tmp/b/ "${r2[@]}"
pg_restore -l /tmp/b > /tmp/toc
id=$(awk '/TABLE DATA public persistence_globals /{sub(/;/,"",$1); print $1}' /tmp/toc)
aws s3 cp --recursive --only-show-errors --exclude '*' --include "$id.dat*" "$all$last" /tmp/b/ "${r2[@]}"
rows=$(pg_restore -a -t persistence_globals -f - /tmp/b | grep -c '^[a-z_]*	')
[ "$rows" -gt 0 ] || { echo "BACKUP NOT OK: persistence_globals came back empty"; exit 1; }
echo "BACKUP OK: $(grep -c 'TABLE DATA' /tmp/toc) tables listed, $rows rows unpacked from one of them"
E
}

case ${1:-} in load | backup) "$1" ;; *) echo 'say load or backup'; exit 2 ;; esac
