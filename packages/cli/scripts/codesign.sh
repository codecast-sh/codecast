#!/bin/bash
# codesign, asked again while Apple's timestamp service is away. Each signature of a release needs a timestamp from it,
# and one missed answer failed a whole release (dp-11486, 2027-01-02). Any other error ends at once, as codesign does.
#   CODESIGN: the binary to run; CODESIGN_RETRY_SECONDS: the first wait, doubled each time. Both for tests.
set -uo pipefail
wait_s="${CODESIGN_RETRY_SECONDS:-5}"
for try in 1 2 3 4 5; do
  said=$("${CODESIGN:-/usr/bin/codesign}" "$@" 2>&1)
  code=$?
  [[ -z "$said" ]] || printf '%s\n' "$said" >&2
  [[ $code -ne 0 && $try -lt 5 && "$said" == *"timestamp service is not available"* ]] || exit $code
  echo "codesign: asking for the timestamp again in ${wait_s}s ($try of 4)" >&2
  sleep "$wait_s"
  wait_s=$((wait_s * 2))
done
