# Watching the switch

For whoever watches `switch.sh` change the production backend. Codecast is down
while it works, so nothing here needs codecast: save this file on the machine you
watch from, and have a plain terminal open there before `go`.

## Before

All of these from the watching machine, which holds the host's ssh key:

```bash
ssh convex-prod 'systemctl show docker -p ActiveEnterTimestamp; docker inspect -f "{{.State.StartedAt}}" convex-backend-1'
ssh convex-prod 'sudo bash switch.sh check codecast/convex-backend:157eb19-p1'   # must end READY
```

Stop if either start time is not the one you expect, or `check` ends REFUSED.

Open the watch in one terminal and leave it. It reconnects by itself:

```bash
while :; do ssh -o ConnectTimeout=5 -o ServerAliveInterval=5 convex-prod 'sudo tail -n 30 -F /root/convex-switch/last/log'; sleep 2; done
```

In a second terminal: `ssh convex-prod 'sudo bash switch.sh go codecast/convex-backend:157eb19-p1'`

## What the log says, and what you do

| Line | Meaning | You |
|---|---|---|
| `DONE` | the new image serves and passed every check | nothing |
| `REFUSED` | nothing was stopped | read the reason, try another night |
| `UNDONE` | the old image serves again | nothing tonight |
| `… left alone, but a person should look at that check` | the old image serves, one check fails | look, but do not restart |
| `Docker has not let go of the old container` | normal: about 2 minutes in December | wait |
| `waited N s; process … holds X GiB` | X falling means it is still exiting | wait |
| `killed the container's shim` | at 4 minutes the script forced Docker to let go | wait one minute |
| `STILL DOWN` | the old image is not back 3 minutes into the undo | the steps below |
| `STUCK` | the script has given up | the steps below |

## STILL DOWN, or STUCK

The script has already killed everything in the container and its shim. See what
is left (`docker inspect` can hang here, `docker ps` does not):

```bash
ssh convex-prod
curl -s -m 3 -w '\n%{http_code}\n' http://127.0.0.1:3210/version   # 200: it serves, stop here
docker ps -a --format '{{.ID}} {{.Names}} {{.Image}} {{.State}} {{.Status}}'
sudo tail -5 /root/convex-switch/last/err; sudo journalctl -u docker -n 30 --no-pager
```

1. **The old container is gone or Exited, and nothing serves.** The start is what
   fails, and `err` says why. Stop the script and start it by hand:
   ```bash
   sudo systemctl stop convex-switch
   sudo bash switch.sh back; sudo bash switch.sh log
   ```
2. **The old container is still listed as Up, and nothing serves.** Docker's own
   record is stuck. Kill the shim once more, then wait a minute:
   ```bash
   C=$(docker ps -q --no-trunc --filter name=convex-backend)
   echo 1 | sudo tee /sys/fs/cgroup/system.slice/docker-$C.scope/cgroup.kill
   sudo pkill -9 -f "containerd-shim.* -id $C "
   ```
3. **Still Up a minute later, or `docker ps` itself hangs.** Restart the Docker
   daemon. This is the last resort.

## Restarting the Docker daemon

Live-restore is off, so this stops **every** container: Postgres, Caddy, the
dashboard and the log collector. Codecast is down already. The new risk is
Postgres: Docker gives it up to 180 seconds to stop, and if it is killed instead
it replays its log on the way up, which can take minutes. Do not do it
while the backup runs (from 09:00 UTC), and do it only when all three hold:

- nothing answers on port 3210,
- step 2 changed nothing,
- 10 minutes have passed since the switch began.

```bash
sudo systemctl stop convex-switch
sudo systemctl restart docker          # can take 3 minutes: do not interrupt it
docker ps --format '{{.Names}} {{.Status}}'   # postgres and codecast-caddy must be Up
docker logs --tail 5 postgres                 # "ready to accept connections"
sudo bash switch.sh back; sudo bash switch.sh log
```

Do it once. If the backend does not serve after that, stop trying things: leave
Postgres alone, reboot nothing, and call Ashot with the last 30 lines of the log
and of `docker ps -a`.

## What happened before

On 2026-12-09 and 2026-12-15 nobody had to force anything. The old server exited
by itself, within about 2 minutes, and the site stayed down until someone ran the
start again, which this script does by itself.
