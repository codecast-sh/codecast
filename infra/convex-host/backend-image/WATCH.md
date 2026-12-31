# Watching the switch

**Nobody restarts or changes this server without a person's yes (Ashot), and the Infra lead
hears of it first.**

For whoever watches `switch.sh` change the production backend. Codecast is down
while it works, so nothing here needs codecast: save this file on the machine you
watch from, `switch.sh`, `readings.sh` and `settings.sh` beside it, and have a plain terminal open
there before `go`.

The restart turns on two settings that make Convex delete replaced document versions
faster (ct-117591). They go in just before `go`, below. It either keeps the version that
runs or moves to the new one too; Ashot's yes names which. Set it in every
terminal you use on the watching machine:

```bash
IMG=settings-only   # the version that runs now, under a second name; for the new version: 157eb19-p1
```

For `settings-only`, give the running version that name first. This restarts nothing:

```bash
ssh convex-prod 'sudo docker tag "$(sudo docker inspect -f "{{.Image}}" convex-backend-1)" codecast/convex-backend:settings-only'
```

## Who is there at 3 AM

While codecast is down no session can message another, and no trigger or message can wake
one. A session goes on only while its turn stays open.

- **The watcher**, a session on Ashot's Main Mac, does everything here. It holds the only
  ssh key to the server and keeps one turn open from the last checks until codecast serves.
- **Ashot** gives one yes beforehand, and the Infra lead knows the restart is coming. The yes covers
  the restart, the version it runs, and one more restart to go back when a limit under After DONE
  is passed. Ask for all three together. From
  the `switching` line until codecast serves no session can reach the watcher, so the watcher
  decides alone, by this page.
- **Ashot is asleep, and no other person is named for the night.** Only the watcher can reach them, with
  `imsg` on that Mac, which needs nothing from codecast. That is why the test text has to
  ring. If they answer, the reply is in Messages: `imsg read <who>` shows it.

## Before

The day before, at 4:40 PM ET, take three `load` readings (below) five minutes apart and
write down their average. It is the usual level for the peak after the switch, and cannot be
taken later.

All of these from the watching machine, which holds the host's ssh key:

First copy main's current `switch.sh` to the server. The rescue and the way back need it, and
both refuse with an older one, which `check` and `go` would not show. This restarts nothing,
and the two hashes must be the same:

```bash
scp switch.sh convex-prod:switch.sh
sha256sum switch.sh; ssh convex-prod 'sha256sum switch.sh; grep -c AGAIN switch.sh'   # the count must not be 0
```

Then:

```bash
ssh convex-prod 'systemctl show docker -p ActiveEnterTimestamp; docker inspect -f "{{.State.StartedAt}}" convex-backend-1'
ssh convex-prod "sudo bash switch.sh check codecast/convex-backend:$IMG"   # must end READY, with no DRIFT line
ssh convex-prod 'sudo bash -s backup' < readings.sh   # must end BACKUP OK, for today's or yesterday's date
```

A DRIFT line here means something else changed since the backend started, and there is
no `go` until someone knows what. `check` names changed environment values only, so once
the two settings are in, any other kind of change would go unnamed.

The backend last started at 2026-12-24T16:22:27Z, with a memory limit of 256 GiB. A later start
means someone restarted it: ask the Infra lead first. Whatever `.env` held at that
start is already running, so any value `check` names was changed after it.

The data disk needs a finished snapshot from the last day, because deleted versions do not
come back. The first line must say `completed`:

```bash
aws ec2 describe-snapshots --region us-east-1 --owner-ids self --filters Name=volume-id,Values=vol-00fc743a09f9540e7 --query 'reverse(sort_by(Snapshots,&StartTime))[:3].[StartTime,State]' --output text
```

In the hour before `go`, take three readings ten minutes apart and write them down.
Their average is the usual level that the limits below are measured against:

```bash
ssh convex-prod 'sudo bash -s load' < readings.sh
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
imsg send <Ashot's number> "Test before the codecast restart. Did this ring? Please reply."
```

The text goes out from Ashot's own account, so it may arrive without a sound: the
reply has to say that it rang. Without that reply there is no `go` tonight.

Stop if the server's `switch.sh` has another hash than yours, either start time is not the
one you expect, `check` ends REFUSED or prints a DRIFT line, the backup check does not end BACKUP OK, no snapshot from the last day is `completed`,
Ashot has not said yes to this restart and to going back once at a limit, the dry run says anything else, or one of those is missing.

Open the watch in one terminal and leave it. It reconnects by itself:

```bash
while :; do ssh -o ConnectTimeout=5 -o ServerAliveInterval=5 convex-prod 'sudo tail -n 30 -F /root/convex-switch/last/log'; sleep 2; done
```

In a second terminal, add the two settings and check again. It must end REFUSED and name
`DOCUMENT_RETENTION_BATCH_INTERVAL_SECONDS DOCUMENT_RETENTION_RATE_LIMIT` and nothing
else:

```bash
ssh convex-prod 'sudo bash -s' <<'E'
cp -p /srv/convex/.env /root/convex-env.before
printf '\nDOCUMENT_RETENTION_RATE_LIMIT=1024\nDOCUMENT_RETENTION_BATCH_INTERVAL_SECONDS=5\n' >> /srv/convex/.env
E
ssh convex-prod "sudo bash switch.sh check codecast/convex-backend:$IMG"
```

Then, once: `ssh convex-prod "sudo ACCEPT_DRIFT=1 bash switch.sh go codecast/convex-backend:$IMG"`
It must print `running detached`, and the first terminal must show new lines within
a few seconds. `NOT STARTED` means nothing was touched.

**If the night stops anywhere before the `switching` line, take the settings out**, or
the next restart, whoever makes it, applies them:

```bash
ssh convex-prod 'sudo sed -i "/^DOCUMENT_RETENTION_RATE_LIMIT=1024$/d;/^DOCUMENT_RETENTION_BATCH_INTERVAL_SECONDS=5$/d" /srv/convex/.env; sudo grep -c ^DOCUMENT_RETENTION_[RB] /srv/convex/.env'   # must print 0
```

## What the log says, and what you do

This table is for the log of `go`. After a `back` or a rescue, `undo:` is expected and means
wait, and `DONE` means the old version serves without the settings. Do not run either a second
time while one is under way.

| Line | Meaning | You |
|---|---|---|
| `DONE` | the backend serves with the settings on and passed every check | the readings under After DONE |
| `REFUSED` | nothing was stopped | take the settings out, read the reason, try another night |
| `undo:` after `go` | the start failed and the script puts the old image back, with the settings still on | `settings-only`: run the rescue below at once. New version: only at `STILL DOWN` |
| `UNDONE` | the old image serves again, with the faster clean-up on | watch the load, as after DONE |
| `… left alone, but a person should look at that check` | the old image serves, one check fails | look, but do not restart |
| `Docker has not let go of the old container` | normal: about 2 minutes in December | wait |
| `waited N s; process … holds X GiB` | X falling means it is still exiting | wait |
| `killed the container's shim` | after 4 minutes on one container, old or new, the script forced Docker to let go | wait one minute |
| `STILL DOWN` | the old image is not back 3 minutes into the undo | the rescue, then the steps below |
| `STUCK` | the script has given up | the rescue, then the steps below |

Expect about 2.5 minutes without an answer, counted from the `switching` line.

## The rescue: the settings stop the start

An undo keeps the settings, so if they are what stops the backend from starting, it fails the
same way until they are out. One command removes both, starts the old image without them and
says when codecast answers:

```bash
ssh convex-prod 'sudo bash -s rescue' < settings.sh
```

In rehearsal on 2026-12-23, on a test machine with made-up data, codecast answered 1 second
after the command when the settings made the backend crash, and 11 seconds after it when they
made it hang. Production holds far more data and may take longer. A crash shows as `undo:`
within seconds of the start; a hang only after the script's 3 minutes, so that case is
about 5 to 6 minutes down in all (an estimate).

The command does nothing while codecast answers, or while a start has not failed yet. If it
ends STOPPED with no answer after 6 minutes, the settings are not the only cause: go on with
STILL DOWN, or STUCK.

## After DONE

Read the backend's memory right away, then after 10 minutes, 1 hour and the next
morning:

```bash
ssh convex-prod 'date -u +%T; docker stats --no-stream --format "{{.Name}} {{.MemUsage}}" convex-backend-1'
```

The old version held 121 of its 256 GiB on 2026-12-23, 17.5 hours after its start, and the
one before it reached 183 in a week. A new one starts far lower. Above 175 GiB, read it
every 10 minutes and tell Ashot and the Infra lead the figure and how fast it grows. That
level alone does not allow a restart: one there needs its own yes from Ashot. Above 230 GiB
for 5 minutes, go back at once, as below: the yes given before `go` covers it, and at the
limit the kernel kills it.

### The load on Postgres

Take the `load` reading every 5 minutes for the first hour, but not between 09:00Z
and about 11:45Z, when the nightly backup runs and slows everything by itself. Read again at the next 4:40 PM ET,
against the average from the day before. Go back when either of these holds in
every reading for 10 minutes:

- `query` is twice the usual level,
- `server CPU` is above 80%.

A line that says `no reading` counts as over the limit: the backend was too slow to answer.
Take the next one a minute later. Leave such a line out of a usual level.

`clean-up` should be above `new rows`. If it is not, the settings do too little; that is no
reason to go back.

The clean-up needs about 3 days to catch up, and until then both changes show in every
speed number. Judge the new image by the 4:40 PM ET hour of a day after that.

### Going back

One more restart, about 2.5 minutes without an answer. The same command after a DONE and
after an UNDONE, for `settings-only` and for the new version. It puts back the version from
before the night and takes the settings out, because in the first hours nobody can tell which
change is to blame:

```bash
ssh convex-prod 'sudo bash -s back' < settings.sh
```

It prints `exactly these differ:` and the two names, then `running detached`, and ends with
`codecast answers, on the old version, without the settings`. It has then checked all three
on the running container. If the connection drops, the restart goes on; follow the log.

`STOPPED` before `running detached` means nothing was restarted and `.env` is as it was: something
else changed since the backend started. Tell the Infra lead what it names. If it
stops for any other reason, or prints `NOT STARTED`, run the same command again: it goes by
what the running backend has. Do not wait for another night.

Ashot's yes before `go` covers this restart once, only when the load limits or the 230 GiB
memory limit above say go back, and only for those two names. Any other restart, or a second
one, needs a new yes. `switch.sh back` alone is not the way
here: it leaves the settings on whenever the old version already serves.

What the clean-up has deleted stays deleted: only versions already replaced for more than 5 days.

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

On 2026-12-24 `docker compose up -d` met an old process that could not be killed yet ("PID … is
zombie") and codecast was down 45 seconds. That can leave the container named
`<id>_convex-backend-1`. `switch.sh` removes the old container before compose runs, so in
rehearsal the same error only made it wait, and the new container got the plain name again.

On 2026-12-09 and 2026-12-15 nobody had to force anything. The old server exited
by itself, within about 2 minutes, and the site stayed down until someone ran the
start again, which this script does by itself.
