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

Prove that this machine can reboot the server from outside, for the case where ssh is
gone. It must answer `DryRunOperation`:

```bash
aws ec2 reboot-instances --dry-run --region us-east-1 --instance-ids i-015ef3512c33009f0
```

See that a reboot would bring everything back: `/srv` in fstab, both services enabled,
and `unless-stopped` for postgres, codecast-caddy and the backend:

```bash
ssh convex-prod 'grep /srv /etc/fstab; systemctl is-enabled docker; systemctl is-enabled ssh ssh.socket; docker inspect -f "{{.Name}} {{.HostConfig.RestartPolicy.Name}}" $(docker ps -q)'
```

Send Ashot one test text, once they have said Ship. `imsg` sends through Messages on
this Mac and needs nothing from codecast:

```bash
imsg send --to <Ashot's number> --text "Test before the codecast restart. Did this ring? Please reply."
```

The text goes out from Ashot's own account, so it may arrive without a sound: the
reply has to say that it rang. Without that reply there is no `go` tonight.

Stop if either start time is not the one you expect, `check` ends REFUSED, the dry
run says anything else, or one of those is missing.

Open the watch in one terminal and leave it. It reconnects by itself:

```bash
while :; do ssh -o ConnectTimeout=5 -o ServerAliveInterval=5 convex-prod 'sudo tail -n 30 -F /root/convex-switch/last/log'; sleep 2; done
```

In a second terminal: `ssh convex-prod 'sudo bash switch.sh go codecast/convex-backend:157eb19-p1'`
It must print `running detached`, and the first terminal must show new lines within
a few seconds. `NOT STARTED` means nothing was touched.

## What the log says, and what you do

| Line | Meaning | You |
|---|---|---|
| `DONE` | the new image serves and passed every check | nothing |
| `REFUSED` | nothing was stopped | read the reason, try another night |
| `UNDONE` | the old image serves again | nothing tonight |
| `… left alone, but a person should look at that check` | the old image serves, one check fails | look, but do not restart |
| `Docker has not let go of the old container` | normal: about 2 minutes in December | wait |
| `waited N s; process … holds X GiB` | X falling means it is still exiting | wait |
| `killed the container's shim` | after 4 minutes on one container, old or new, the script forced Docker to let go | wait one minute |
| `STILL DOWN` | the old image is not back 3 minutes into the undo | the steps below |
| `STUCK` | the script has given up | the steps below |

Expect about 2.5 minutes without an answer, counted from the `switching` line.

## After DONE

Read the backend's memory right away, then after 10 minutes, 1 hour and the next
morning:

```bash
ssh convex-prod 'date -u +%T; docker stats --no-stream --format "{{.Name}} {{.MemUsage}}" convex-backend-1'
```

The old version held 146 of its 192 GiB on 2026-12-22, seven days after its start. A new
one starts far lower and should level off below that. Above 146 GiB on the first day,
tell the Head of Infrastructure. Above 175 GiB, run `sudo bash switch.sh back`: at the
limit the kernel kills it.

## STILL DOWN, or STUCK

The script kills everything in the stuck container at once, and its shim after 4
minutes on it. If the log has no `killed the container's shim` line yet, wait for
it until 5 minutes into the undo. See what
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
   record is stuck. Kill what is left and the shim, then wait a minute. Keep this
   terminal open, because step 3 needs `$C`:
   ```bash
   C=$(docker ps -aq --no-trunc --filter name=convex-backend); echo $C
   echo 1 | sudo tee /sys/fs/cgroup/system.slice/docker-$C.scope/cgroup.kill
   sudo pkill -9 -f "[c]ontainerd-shim.* -id $C "
   ps axo pid,stat,etime,args | grep "[c]ontainerd-shim.* -id $C "   # must print nothing
   ```
   The script goes on by itself once Docker lets go. If it has ended, use step 1.
3. **Still Up a minute later, or `docker ps` itself hangs.** Restart the Docker
   daemon. This is the last resort.

## Restarting the Docker daemon

Live-restore is off, so this stops **every** container: Postgres, Caddy, the
dashboard and the log collector. Codecast is down already. The new risk is
Postgres: Docker gives it up to 180 seconds to stop, and if it is killed instead
it replays its log on the way up, which can take minutes. Do it only when all
of these hold:

- nothing answers on port 3210,
- step 2 changed nothing,
- 10 minutes have passed since the switch began,
- it is before 08:50 UTC (the backup reads Postgres from 09:00), or the backup is
  stopped: `sudo systemctl disable --now pg-backup.timer; sudo systemctl stop
  pg-backup.service`. Disabled, so that a reboot does not start a missed backup while
  the database recovers. Turn it back on once codecast serves:
  `sudo systemctl enable --now pg-backup.timer` (a missed backup then runs at once).

**The backend's shim must be gone first.** With a stuck one left, the new daemon
hangs while it restores containers and brings nothing back, Postgres included.
That is what the last command in step 2 checks.

```bash
sudo systemctl stop convex-switch
sudo systemctl restart docker          # up to 3 minutes for Postgres to stop
docker ps --format '{{.Names}} {{.Status}}'   # postgres and codecast-caddy must be Up
docker logs --tail 5 postgres                 # "ready to accept connections"
sudo bash switch.sh back; sudo bash switch.sh log
```

If the restart has not returned after 4 minutes, see whether it waits on that
shim, from a second terminal with the same `$C`, and kill it. The daemon then
comes up within seconds:

```bash
sudo journalctl -u docker -n 5 --no-pager            # last line "Restoring containers: start."
sudo pkill -9 -f "[c]ontainerd-shim.* -id $C "
```

Restart it once. If the backend does not serve after that, go to the reboot.

## Rebooting the server

The last step, once, and only if Ashot's answer to the card included it. Not rehearsed
for this case. The backup rule above holds here too. Save the evidence on this machine
first:

```bash
ssh convex-prod 'sudo tail -n 60 /root/convex-switch/last/log; docker ps -a; sudo journalctl -u docker -n 60 --no-pager' > ~/convex-switch-evidence.txt
ssh convex-prod 'sudo systemctl stop convex-switch; sudo systemctl reboot'
```

**How long to wait.** On 2026-12-13 this server took 4.3 minutes to shut down. After it
started again, `/srv` was mounted and the containers had started by themselves within 41
seconds, and codecast answered after 76. That was a stop and start; a reboot has not
been timed. So expect ssh within 6 minutes, and call the reboot
failed when it does not answer after 10. Then, once, from outside:

```bash
aws ec2 reboot-instances --region us-east-1 --instance-ids i-015ef3512c33009f0
```

AWS forces that one if the system does not shut down by itself. Give it 10 minutes too.
Never stop and start the instance: that is a different operation from a reboot.

**The backend stays down after a reboot until you start it**, because the script stopped
it by hand and turned its automatic restart off. Postgres and Caddy come back by
themselves. Once `findmnt /srv` prints a line and `docker ps` shows both Up:

```bash
ssh convex-prod 'sudo bash switch.sh back; sleep 60; sudo bash switch.sh log'
```

Call it failed if the log does not say DONE and `/version` does not answer 5 minutes
after that.

## If codecast is still down

Send Ashot one text with `imsg`, as in the test: since when codecast is down, and what
you are doing about it. No second one unless they answer. Keep working on it: read the
logs, leave Postgres alone, reboot nothing again.

Rehearsed on 2026-12-22 with the backend dead and its shim frozen: the script
freed it by killing the shim after 4 minutes (271 s down). A daemon
restart with the shim still there hung for more than 5 minutes, and came up 2 s
after the shim was killed. With the shim killed first it took 11 s. That machine
ran no Postgres.

## What happened before

On 2026-12-09 and 2026-12-15 nobody had to force anything. The old server exited
by itself, within about 2 minutes, and the site stayed down until someone ran the
start again, which this script does by itself.
