#!/bin/bash
# Full pg_dump of the codecast Convex database to R2.
#
# The database is about 1 TB, so the dump runs in parallel (directory format,
# one file per table, zstd) into a staging directory on the host's data disk,
# then uploads that directory to R2. A single-stream gzip dump piped to R2 could
# not finish in its time limit, and a stream upload has to be sized in advance.
#
# A backup is complete only when its COMPLETE object exists: it is written last,
# after every table file uploaded. A failed run deletes what it uploaded.
#
# Restore: aws s3 cp --recursive s3://$R2_BUCKET/backups/pg-codecast-<date>/ dir/
#          pg_restore -j 16 --no-owner -d <db> dir/   (skip the COMPLETE file)
set -euo pipefail

DATE="$(date -u +%Y-%m-%d)"
NAME="pg-codecast-${DATE}"
STAGE_ROOT="${STAGE_ROOT:-/stage}"
STAGE="${STAGE_ROOT}/${NAME}"
PREFIX="s3://${R2_BUCKET}/backups/${NAME}/"
JOBS="${PG_DUMP_JOBS:-8}"
KEEP_DAYS="${KEEP_DAYS:-7}"
# The dump is compressed to well under the database size; refuse to start
# without room for it rather than fill the disk Postgres lives on.
MIN_FREE_GB="${MIN_FREE_GB:-800}"
R2=(--endpoint-url "${R2_ENDPOINT}")

log() { echo "[pg-backup] $(date -u +%FT%TZ) $*"; }

free_gb="$(df -BG --output=avail "${STAGE_ROOT}" | tail -1 | tr -dc 0-9)"
if [ "${free_gb}" -lt "${MIN_FREE_GB}" ]; then
  log "FAILED: ${free_gb} GB free under ${STAGE_ROOT}, need ${MIN_FREE_GB}"
  exit 1
fi

uploaded=0
on_exit() {
  status=$?
  rm -rf "${STAGE}"
  if [ "${status}" -ne 0 ] && [ "${uploaded}" -eq 1 ]; then
    log "FAILED: removing partial ${PREFIX}"
    aws s3 rm --recursive "${PREFIX}" "${R2[@]}" >/dev/null || true
  fi
}
trap on_exit EXIT

rm -rf "${STAGE}"
log "dumping codecast with ${JOBS} jobs into ${STAGE}"
START="$(date +%s)"
# --no-owner/--no-privileges so a restore doesn't depend on the source roles.
# The full database, Convex's own `indexes` table included: Convex needs it for
# a faithful, restorable snapshot.
pg_dump -Fd -j "${JOBS}" --compress=zstd:3 --no-owner --no-privileges \
  -f "${STAGE}" "${DATABASE_URL}"
DUMPED="$(date +%s)"
SIZE="$(du -sb "${STAGE}" | cut -f1)"
log "dumped $((SIZE / 1000000000)) GB in $((DUMPED - START))s; uploading to ${PREFIX}"

aws configure set default.s3.max_concurrent_requests 32
aws configure set default.s3.multipart_chunksize 256MB
uploaded=1
aws s3 cp --recursive --only-show-errors "${STAGE}/" "${PREFIX}" "${R2[@]}"
DONE="$(date +%s)"
printf 'bytes=%s dump_s=%s upload_s=%s finished=%s\n' \
  "${SIZE}" "$((DUMPED - START))" "$((DONE - DUMPED))" "$(date -u +%FT%TZ)" \
  | aws s3 cp - "${PREFIX}COMPLETE" "${R2[@]}"
log "uploaded in $((DONE - DUMPED))s"

# Rotate: drop pg-codecast-* backups older than KEEP_DAYS, both the directory
# backups and any single-file .dump left from the old format. Scoped to this
# prefix only; never touches the old convex-*.zip backups or backups-archive/.
CUTOFF="$(date -u -d "${KEEP_DAYS} days ago" +%Y-%m-%d)"
aws s3 ls "s3://${R2_BUCKET}/backups/" "${R2[@]}" | awk '{print $NF}' | while read -r f; do
  case "${f}" in
    pg-codecast-*)
      d="${f#pg-codecast-}"; d="${d%/}"; d="${d%.dump}"
      if [ "${d}" \< "${CUTOFF}" ]; then
        if [ "${f%/}" != "${f}" ]; then
          aws s3 rm --recursive "s3://${R2_BUCKET}/backups/${f}" "${R2[@]}" >/dev/null
        else
          aws s3 rm "s3://${R2_BUCKET}/backups/${f}" "${R2[@]}" >/dev/null
        fi
        log "rotated ${f}"
      fi ;;
  esac
done

log "complete"
