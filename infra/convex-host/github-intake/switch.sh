#!/bin/bash
# Points Caddy at the intake, proves it through the public address, watches
# what the backend stores, and puts the old Caddyfile back by itself if
# anything is off. Run as root on the host:
#   ./switch.sh <live Caddyfile>
# A wrong route can answer GitHub 200 and drop the delivery. Nothing afterwards
# would show that, so every step here looks for where the delivery ended up.
set -euo pipefail
cd "$(dirname "$0")"
LIVE=$1
CADDY=${CADDY_CONTAINER:-codecast-caddy}
LOGTAIL=${LOGTAIL_CONTAINER:-convex-logtail-logtail-1}
URL=${INTAKE_URL:-https://convex.codecast.sh/api/webhooks/github-app}
RESOLVE=${INTAKE_RESOLVE:-convex.codecast.sh:443:127.0.0.1} # this machine's own Caddy, by its public name
HEALTH=${INTAKE_HEALTH:-http://127.0.0.1:3220/healthz}
SAMPLE_S=${SAMPLE_S:-60}
SAMPLES=${SAMPLES:-5}
CURL=(curl -s ${INTAKE_CURL_FLAGS:-})

ping_id() { echo "switch-$(date +%s%N)"; }
ping() {
  "${CURL[@]}" -m 30 --resolve "$RESOLVE" -H 'Content-Type: application/json' -H "X-GitHub-Delivery: $1" \
    -H 'X-GitHub-Event: ping' -H "X-Hub-Signature-256: $SIGNATURE" -d '{}' "$URL" || true
}
# A signed ping (the backend stores nothing for it) must be on the intake's disk and go on to the backend.
prove_intake() {
  local id answer
  id=$(ping_id); answer=$(ping "$id")
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if docker compose logs --since 2m intake 2>&1 | grep "ping $id sent: ignored" >/dev/null; then return 0; fi
    sleep 1
  done
  echo "the ping did not go through the intake; the answer was '${answer:0:200}'"
  return 1
}
# The backend's own route says so in its answer. It can be slow when the backend is full, hence three tries.
prove_route() {
  local answer=""
  for _ in 1 2 3; do
    answer=$(ping "$(ping_id)")
    case "$answer" in *'"ignored":true'*) return 0 ;; esac
    sleep 2
  done
  echo "the backend's own route did not answer the ping; the answer was '${answer:0:200}'"
  return 1
}
# Deliveries stored in the last $1 seconds; -1 when the backend does not say.
stored_in_last() {
  local now
  now=$(date +%s%3N)
  docker exec -i "$LOGTAIL" node --input-type=module - $((now - $1 * 1000)) "$now" < stored-count.mjs || echo -1
}
reload() { docker kill --signal=USR1 "$CADDY" >/dev/null; sleep 2; }
# Written in place: the container has this inode mounted, and a new file would not reach it.
restore() {
  trap - EXIT
  trap '' HUP INT TERM
  cat "$LIVE.before-intake" > "$LIVE" || true
  reload || true
  docker compose start intake || true # It still has to send on what it took.
  if prove_route; then echo "RESTORED: the old Caddyfile is live and webhooks reach the backend's own route"
  else echo "RESTORED the old Caddyfile, but the ping got no answer from the backend's route: look at Caddy now"; fi
  exit 1
}

# ── Before touching anything ──
if grep -q github_app_deliveries "$LIVE"; then echo "$LIVE already has the intake route"; exit 1; fi
NEW=$(mktemp)
# From the live file as it is now, so whatever else was changed on the host stays.
./add-route.sh "$LIVE" > "$NEW"
chmod 644 "$NEW"
docker cp "$NEW" "$CADDY:/tmp/Caddyfile.new"
docker exec "$CADDY" caddy validate --adapter caddyfile --config /tmp/Caddyfile.new >/dev/null
SIGNATURE=$(docker compose exec -T intake node -e 'process.stdout.write("sha256=" + require("crypto").createHmac("sha256", process.env.GITHUB_APP_WEBHOOK_SECRET).update("{}").digest("hex"))')
prove_route
before=$(stored_in_last $((SAMPLE_S * 3)))
if [ "$before" -le 0 ]; then echo "no count of stored deliveries to compare with (got $before)"; exit 1; fi
before=$((before / 3))
echo "before: $before deliveries stored per $SAMPLE_S s"

# ── The switch ──
cp -p "$LIVE" "$LIVE.before-intake"
trap restore EXIT
trap 'exit 1' HUP INT TERM
cat "$NEW" > "$LIVE"
reload
prove_intake
echo "the ping went through the intake"
docker compose stop intake
prove_route
echo "with the intake stopped, the ping reached the backend's own route"
docker compose start intake
sleep 3
prove_intake

# ── What the backend stores must hold up. Undone at two low samples in a row; a quiet spell can cause that too, and costs only a retry. ──
low=0
for i in $(seq 1 "$SAMPLES"); do
  sleep "$SAMPLE_S"
  now=$(stored_in_last "$SAMPLE_S")
  health=$("${CURL[@]}" -m 5 "$HEALTH" || true)
  echo "after, sample $i of $SAMPLES: $now stored; $health"
  case "$health" in *'"stalled":true'* | '') echo "the intake is stalled or silent"; exit 1 ;; esac
  if [ "$now" -lt $((before / 2)) ]; then low=$((low + 1)); else low=0; fi
  if [ "$low" -ge 2 ]; then echo "stored deliveries fell below half of $before"; exit 1; fi
done
trap - EXIT HUP INT TERM
echo "SWITCHED: the intake is live"
