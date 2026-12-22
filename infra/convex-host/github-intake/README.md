# GitHub App webhook intake

Answers GitHub for `POST /api/webhooks/github-app` and hands the deliveries to the backend in batches. `intake.mjs` says how it works and why; `../Caddyfile` holds the route and its fallback.

- **200** means the delivery is on disk. It is sent to `githubIntake:storeDeliveries`, which checks GitHub's signature again and drops an id it has.
- **Anything else** (service down, stuck, or declining a delivery) goes to the backend's own webhook route, by Caddy's retry. Installation events always go there.
- At most two calls are in flight: one for CI events, one for the rest.

`curl -s 127.0.0.1:3220/healthz` on the host shows what waits (`waiting`, `oldest_s`), whether the backend refuses batches (`stalled`) and how many were set aside (`failed`). Files in `spool/failed` are tried again every hour for 3 days, then left for a person.

## Rotating the webhook secret

The secret has two homes: the backend's environment (`GITHUB_APP_WEBHOOK_SECRET`) and `.env` here. Rotating it means changing both. Change the backend first, then GitHub, then `.env` here with `sudo docker compose up -d`. A mismatch loses nothing the backend would have taken:

- **This service has the old one, the backend the new one:** it declines every delivery, and Caddy sends each to the backend's own route, which takes it.
- **The backend has the old one, this service the new one:** the service accepts, the backend rejects the signature, and the deliveries wait in `spool/failed`. They go in within the hour after the backend is corrected, or at once with `sudo docker compose restart`. The backend's own route would have refused them.

A delivery the backend had not taken yet when its secret changed stays in `spool/failed`: its signature is under the old secret for good. That is a few seconds of deliveries when nothing is backed up.

## Putting it on the host

Needs SSH to `convex-prod` with sudo. Nothing in Cloudflare, AWS or the GitHub App changes. The backend is not restarted. `githubIntake:storeDeliveries` must be deployed first; step 3 proves it.

1. **Check Caddy, changing nothing.**
   ```bash
   sudo docker exec codecast-caddy caddy version      # must be 2.11.2 or newer
   sudo docker inspect codecast-caddy --format '{{json .Config.Cmd}} {{json .Mounts}}'
   ```
   Stop here if it is older: on 2.8 and 2.10 the fallback answers 502. The command must be `caddy run --config /etc/caddy/Caddyfile …`; the mounts name the live Caddyfile (`$LIVE` below). Diff `$LIVE` against `git show 738a45a28:infra/convex-host/Caddyfile`; carry over anything that differs.
2. **Start the service.** No traffic reaches it yet. Copy this directory to `/srv/convex-github-intake`, then:
   ```bash
   cd /srv/convex-github-intake
   sudo install -d -o 1000 -g 1000 spool
   # The backend's own secret, never printed. Stops unless exactly 64 characters arrive.
   sudo sh -c 'umask 077; docker exec -i convex-logtail-logtail-1 node --input-type=module - < read-secret.mjs > .env.new && [ "$(wc -c < .env.new)" -eq 91 ] && mv .env.new .env && echo "secret in place" || { rm -f .env.new; echo "STOP: no secret written"; exit 1; }'
   sudo docker compose up -d --build
   ```
   Go on only after `secret in place`.
3. **Prove the way to the backend** with a signed `ping`, which the backend ignores:
   ```bash
   sudo docker compose exec -T intake node -e '
     const b = "{}", s = "sha256=" + require("crypto").createHmac("sha256", process.env.GITHUB_APP_WEBHOOK_SECRET).update(b).digest("hex");
     fetch("http://127.0.0.1:3220/", { method: "POST", body: b, headers: { "X-GitHub-Delivery": "rollout-" + Date.now(), "X-GitHub-Event": "ping", "X-Hub-Signature-256": s } }).then((r) => console.log(r.status))'
   sleep 15; curl -s 127.0.0.1:3220/healthz
   ```
   Go on only with `200`, `"sent":1` and `"failed":0`. `failed` means the secret is wrong; `stalled` or `waiting` means the function is missing or the backend is not answering (`sudo docker compose logs`).
4. **Switch Caddy over.** Every open connection through Caddy closes once, so every client's websocket reconnects at the same moment. No request is refused.
   ```bash
   sudo cp -p "$LIVE" "$LIVE.before-intake"
   sudo docker cp Caddyfile.new codecast-caddy:/tmp/Caddyfile.new     # ../Caddyfile from the repo
   sudo docker exec codecast-caddy caddy validate --adapter caddyfile --config /tmp/Caddyfile.new
   sudo sh -c "cat Caddyfile.new > '$LIVE'"                           # keeps the inode; mv would not reach the container
   sudo docker exec codecast-caddy grep -c 3221 /etc/caddy/Caddyfile  # not 0
   sudo docker kill --signal=USR1 codecast-caddy
   sudo docker logs --since 1m codecast-caddy 2>&1 | grep -i 'reload'  # "successfully reloaded config from file"
   ```
   There is no `caddy reload`: the admin endpoint is off. If the log says the signal was ignored, `sudo docker restart -t 2 codecast-caddy` does it, with a gap of a second or so.
5. **Watch.** `healthz` should show `accepted` rising by about 20 a second, `oldest_s` of a few seconds and `failed` at 0.

## Undoing it

- **At once, dropping no connections:** `cd /srv/convex-github-intake && sudo docker compose stop`. Caddy sends every delivery to the backend's own route. What was accepted stays in `spool/`; `sudo docker compose start` sends it.
- **For good:** `sudo sh -c "cat '$LIVE.before-intake' > '$LIVE'"`, then the same `USR1` signal. Connections close once more. Leave the service running until `healthz` shows nothing waiting, then `sudo docker compose down`.

## Tests

`node --test intake.test.mjs` runs in CI. `caddy.test.mjs` runs the real Caddyfile and needs `CADDY_BIN`; run it whenever the route or the host's Caddy version changes.
