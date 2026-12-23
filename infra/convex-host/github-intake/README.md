# GitHub App webhook intake

Answers GitHub for `POST /api/webhooks/github-app` and hands the deliveries to the backend in batches. `intake.mjs` says how it works and why; `route.caddy` and `hop.caddy` hold the route and its fallback.

**It is switched off.** Nothing here runs on the host, and `../Caddyfile`, the live file, does not mention it. `switch.sh` puts the route into the host's file as it finds it (`add-route.sh`), so whatever else changed there stays. After a switch, commit the same change: `./add-route.sh ../Caddyfile > /tmp/c && cat /tmp/c > ../Caddyfile`. The tests hold before and after it.

- **200** means the delivery is on disk. It is sent to `githubIntake:storeDeliveries`, which checks GitHub's signature again and drops an id it has.
- **Anything else** (service down, stuck, or declining a delivery) goes to the backend's own webhook route, by Caddy's retry. Installation events always go there.
- At most two calls are in flight: one for CI events, one for the rest.

`curl -s 127.0.0.1:3220/healthz` on the host shows what waits (`waiting`, `oldest_s`), whether the backend refuses batches (`stalled`) and how often one was set aside since the last start (`failed`). Files in `spool/failed` that are safe to arrive late (pushes, opened and merged pull requests, reviews, comments, opened issues) are tried again every hour for 3 days. The others, check runs, pull request edits and closes without a merge among them, stay there for a person: sent late, they would replace newer state. Nothing deletes them, and they count toward the 10 GB the service may keep (`spool_bytes`). At that size it declines new deliveries, which then go to the backend's own route, until someone clears `spool/failed` and restarts it.

## Rotating the webhook secret

The secret has two homes: the backend's environment (`GITHUB_APP_WEBHOOK_SECRET`) and `.env` here. Rotating it means changing both. Change the backend first, then GitHub, then `.env` here with `sudo docker compose up -d`. A mismatch loses nothing the backend would have taken:

- **This service has the old one, the backend the new one:** it declines every delivery, and Caddy sends each to the backend's own route, which takes it.
- **The backend has the old one, this service the new one:** the service accepts, the backend rejects the signature, and the deliveries wait in `spool/failed`. Those safe to arrive late go in within the hour after the backend is corrected, or at once with `sudo docker compose restart`. The others stay, and their checks and pull requests catch up with the next event for them. The backend's own route would have refused them all.

A delivery the backend had not taken yet when its secret changed stays in `spool/failed`: its signature is under the old secret for good. That is a few seconds of deliveries when nothing is backed up.

## Putting it on the host

Needs SSH to `convex-prod` with sudo. Nothing in Cloudflare, AWS or the GitHub App changes. The backend is not restarted. `githubIntake:storeDeliveries` must be deployed first; step 3 proves it.

1. **Check Caddy, changing nothing.**
   ```bash
   sudo docker exec codecast-caddy caddy version      # must be 2.11.2 or newer
   sudo docker inspect codecast-caddy --format '{{json .Config.Cmd}} {{json .Mounts}}'
   ```
   Stop here if it is older: on 2.8 and 2.10 the fallback answers 502. The command must be `caddy run --config /etc/caddy/Caddyfile …`; the mounts name the live Caddyfile (`$LIVE` below). See what the switch would change, which must be the route and the hop and nothing else: `./add-route.sh "$LIVE" | diff "$LIVE" -` in this directory.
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
4. **Switch Caddy over, with the script.**
   ```bash
   sudo ./switch.sh "$LIVE"
   ```
   It goes on only while each step proves where a delivery ended up, and it puts the old file back by itself when one does not, or when the session drops:
   - before: a signed ping reaches the backend's own route, and the backend says how many deliveries it stored per minute;
   - after the reload: a signed ping to the public address is on the intake's disk and goes on to the backend within 10 s;
   - with the intake stopped for a moment: the ping reaches the backend's own route, so the fallback works here;
   - for five minutes: undone if the backend stores less than half of the earlier rate twice in a row, or the intake stalls.

   It ends with `SWITCHED` or `RESTORED`. Every open connection through Caddy closes once per reload, so every client's websocket reconnects at the same moment: stay away from the evening peak. There is no `caddy reload`, since the admin endpoint is off; the script sends `USR1`.

Never take a 200 as proof. Caddy answers a request that no site matches with an empty 200, and a wrong route loses every delivery that way while GitHub lists them as delivered.

## Undoing it

- **At once, dropping no connections:** `cd /srv/convex-github-intake && sudo docker compose stop`. Caddy sends every delivery to the backend's own route. What was accepted stays in `spool/`; `sudo docker compose start` sends it.
- **For good:** `sudo sh -c "cat '$LIVE.before-intake' > '$LIVE'"`, then the same `USR1` signal. Connections close once more. Leave the service running until `healthz` shows nothing waiting, then `sudo docker compose down`.

## Tests

`node --test intake.test.mjs` runs in CI. `caddy.test.mjs` (the live Caddyfile with the route, over HTTPS, by its real name) and `switch.test.mjs` need `CADDY_BIN`; run them whenever the route, the script or the host's Caddy version changes.
