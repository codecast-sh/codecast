# The production Convex host

**Nobody restarts or changes this server without a person's yes (Ashot), and the
Infra lead (`cast role wake @infra`) hears of it first.** Everyone on codecast is on it.

What is actually running, as of 2026-11-12. The files beside this one are the
source of truth for configuration; this file records the facts about the machine
that no file in the repo can tell you.

## The machine

| | |
|---|---|
| Instance | `i-015ef3512c33009f0`, `r8g.48xlarge` (192 vCPU, 1536 GB RAM, Graviton4) since 2026-12-13, `r8g.24xlarge` from 2026-11-12, launched 2026-11-10 from AMI `ami-058ffe161035c37b5` (a copy of the previous host's root disk) |
| Account / region | AWS `045275879943` (the default AWS CLI profile), `us-east-1d` |
| Address | `184.192.248.132`, an Elastic IP (`eipalloc-0fb9c5bd0778d91f6`) |
| Disk | 4 TB gp3 (`vol-00fc743a09f9540e7`, 16000 IOPS, 1000 MB/s) mounted at `/srv` by filesystem label `codecast-data`, restored from a snapshot of the previous host's data volume |
| SSH | `ssh convex-prod` (alias in `~/.ssh/config`; key `~/.ssh/codecast-union.pem`, `IdentitiesOnly` required) |
| DNS | `convex.codecast.sh`, an A record in Cloudflare, NOT proxied, TTL 60 |

**The previous host is parked and must stay stopped.** Until 2026-11-10 prod ran on
`i-008b985d1d176faa2` in Union's AWS account `767398104971` (Elastic IP
`35.174.124.200`, data volume `vol-0c1fb3f658ebb7d8e`). AWS restricted that account
after flagging access keys, and refused to start the host after a resize stop, so
prod was rebuilt here from snapshots with no data lost (down 19:16 to 23:17 UTC).
The old data volume is detached. Starting the old host with it reattached would
run a second Convex with its own crons and side effects against a stale copy.

It was an `r7g.16xlarge` (64 vCPU) from 2026-10-23 to 2026-11-12, when 28 hours at
83 to 87% CPU (a 131-file import cycle in the Convex modules, and queries
re-running on heartbeat-rate writes; ct-92329, ct-92571) held Union's line
behind it, and Ashot moved it to 96 Graviton4 cores. The stop took 2.5 minutes
(Postgres flushing), the start 20 seconds, and the backend reported healthy at
3.5 minutes; both volumes were snapshotted while stopped
(`snap-0c69d9e9110457fe8` data, `snap-027e88d9e91dc3945` root).
It was an `r7g.8xlarge` (32 vCPU) from 2026-09-22 to 2026-10-23, when a day at
80 to 94% CPU from the growing agent fleet moved it to 64 vCPU (sd-1280).
It was an `r7g.4xlarge` (16 vCPU) until 2026-09-22. CPU, not memory, forced the
change: the box ran at 85 to 95% average CPU for four to eight hours on each of
four straight workdays, and API calls began to time out at peak (sd-189).

**The address is an Elastic IP because it has to be.** `convex.codecast.sh` is
unproxied, so DNS points straight at this machine. Before 2026-09-22 the box
used the automatically assigned public address, which changes on every stop and
start. Any resize, or AWS hardware maintenance, would have moved the address and
left the site pointing at nothing until someone noticed. Keep the Elastic IP
attached, and keep the DNS TTL at 60 so a planned move costs a minute.

## How it comes back after a reboot

Every container carries `restart=unless-stopped` and `docker.service` is
enabled, so a reboot brings the whole stack back with no human action. The
resize on 2026-09-22 took 2 minutes 20 seconds of downtime, end to end, on that
mechanism alone.

`codecast-convex.service` exists but is DISABLED, deliberately. Do not enable it
without reading the next paragraph: it runs `docker compose up -d` in
`/srv/convex`, which would start this directory's `caddy` service and fail,
because the Caddy container that is actually serving was started outside compose
and already holds ports 80 and 443.

## Known drift between this directory and the host

- **Caddy runs outside compose.** The live container is named `codecast-caddy`
  and carries no compose labels. The `caddy` service in `docker-compose.yml`
  describes it but does not manage it.
- **Postgres lives in its own project**, `/srv/postgres`, from
  `infra/host/postgres/docker-compose.yml`. It is a separate compose project on
  the shared external `codecast` network.
- **Caddy also reads rules that exist only on the host**, `*.caddy` in
  `/srv/caddy/config/local`. If a path answers 403 and the Caddyfile does not
  say why, look there. See "Rules on the host" below.

The first two mean that `docker compose up -d` in `/srv/convex` is NOT how you restart
this stack. Restart one container by name instead.

## Rules on the host

`/srv/caddy/config/local/*.caddy` (inside the container `/config/local`) holds
rules that stay out of this repository. No file is fine. A rebuilt host needs
the directory copied over from the old one.

To change one, check first, then have Caddy reread its files:

```bash
docker exec codecast-caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker kill -s USR1 codecast-caddy
docker logs --since 10s codecast-caddy 2>&1 | grep "config from file"
```

- **Never leave a file there that does not pass `validate`.** The signal still
  succeeds and Caddy keeps serving the old rules, but its next start exits 1
  and `convex.codecast.sh` stays down. The log says `successfully reloaded` or
  `failed to reload`.
- The reread needs no restart, but it closes every open sync connection once;
  clients reconnect by themselves.
- A bare `respond` loses to the `handle` blocks of the Caddyfile, so put each
  rule in a `handle` of its own, with the braces on separate lines:

```caddy
@blocked path /some/path
handle @blocked {
	respond 403
}
```

## Getting the image back

The backend runs `ghcr.io/convex/convex-backend@sha256:69885bae7376…`. Upstream
moved its images there from `ghcr.io/get-convex/…`, which refuses anonymous
pulls since at least 2026-12-22; the digests are the same at both. If the host
loses its copy, `docker pull` the reference in `docker-compose.yml`. The file on
the host still names the old path until the next planned restart, because
changing it recreates the container on the next `docker compose up`.

`backend-image/` holds our patches to that revision and how to build them.

## Function logs

The backend keeps its function log only in memory, about 70 seconds at
production load, so `npx convex logs --history` cannot reach anything older.
`logtail/` (its own compose project in `/srv/convex-logtail`, started
2026-10-09) streams it to `/srv/convex/logs/<YYYY-MM-DD>/<HH>*.jsonl.gz`, UTC
hours, one `convex logs --jsonl --success` event per line, kept 14 days. That is
about 1.1 GB a day gzipped. An hour can have several files (one per tail
restart); read them together:

```bash
ssh convex-prod 'zcat /srv/convex/logs/2026-10-09/17*.jsonl.gz' | grep '"accountSwitch:'
```

The tail starts from "now" whenever it restarts, so a restart leaves a gap of
seconds. The current hour's file is still open: it reads up to the last
5-second flush and then zcat warns "unexpected end of file", which is expected. Its admin key lives only in `/srv/convex-logtail/.env`.

## Disk the backend never gives back

The self-hosted backend never deletes a blob from `/srv/convex/data/storage`
(upstream calls `delete_object` only for exports), and each backend process
leaves its scratch directory in `/srv/convex/data/tmp` when it dies. On
2026-11-24 (ct-60898) that was 378 GB of replaced search segments, 72 GB of old
source packages, 9 GB of deleted files and ~67 GB of dead processes' tmp dirs.

- `storage-gc.py` (run on the host as root) lists blobs no retained revision of
  `_index`, `_source_packages`/`_modules`/`_external_deps_packages` or
  `_file_storage` names and that are older than 7 days. It is a dry run unless
  given `--quarantine <dir>` (rename aside) or `--delete`, and it re-reads the
  references before removing anything.
- A `.tmp*` directory under `data/tmp` created before the running backend's
  `docker inspect -f '{{.State.StartedAt}}' convex-backend-1` belongs to a dead
  process. The live one grows ~6 GB a day until the next restart.

## How full the disks are

Nobody needs to sign in here to learn it. `disk-report/` is a systemd timer that
sends the size and free space of `/srv` and of the root disk to PostHog every ten
minutes, as the event `server_disk`:

```bash
cast metrics query "select timestamp, properties.srv_free_percent, properties.root_free_percent from events where event = 'server_disk' and properties.host = 'convex-prod' order by timestamp desc limit 5" --source codecast-posthog
```

It runs as a user that exists only during the run, reads two disk figures, tries
once and ends within 30 seconds. The only key in it is the public one our apps
ship with, which can write events and read nothing. If `/srv` is not mounted it
sends nothing, because the figure would be the root disk's.

Copy the directory to the host and run there, each safe to repeat:

```bash
sudo ./disk-report.sh install   # sends one value, then starts the timer; takes itself out again if that fails
sudo ./disk-report.sh check     # prints the value without sending it, and the last and next run
sudo ./disk-report.sh remove    # takes it out; only its lines in the system journal stay
```

`install` and `remove` run `systemctl daemon-reload`, which also picks up any
other unit file changed on the host since the last one.

`./alarms.sh add`, from any machine signed in to codecast, makes the four
alarms: under 1,300 GiB free on `/srv` (the backup refuses to run under
800), under 10 days until it is full at the growth of the last 3 days (once a
day of reports exists), under 15 percent free on the root disk, and no report
for an hour. The key is public, so anyone could send a false figure: let no
deletion or restart depend on one alone. Run it after the first value has arrived. Remove them with `cast metrics
rm` before taking the report out, or the last one rings.

`disk_report_test.py` and `./alarms.sh try` test it with made-up figures.

## Old revisions in Postgres

Convex writes a new row for every change to a document and deletes the replaced
one after `DOCUMENT_RETENTION_DELAY` (5 days). The job that deletes them has its
own speed limits, and when it scans fewer rows than Convex writes, the cursor
falls behind without an error and Postgres grows. On 2026-12-23 upstream's
defaults (256 deletes a second, one pass of 10,000 rows a minute) scanned 140
rows a second against 304 written, the job was 5.9 days behind, and Postgres
had grown about 34 GB a day. These two lines are planned for `/srv/convex/.env`
with the restart in ct-117591. Do not add them before that night: `switch.sh
check` refuses when `.env` has changed since the backend started.

```
DOCUMENT_RETENTION_RATE_LIMIT=1024
DOCUMENT_RETENTION_BATCH_INTERVAL_SECONDS=5
```

To check it, read `http://127.0.0.1:3210/metrics` on the host, where every name
below starts with `convex_local_backend_`:

- **How old the oldest kept revisions are:**
  `document_retention_cursor_age_seconds`, the rise in `_sum` divided by the rise
  in `_count` between two readings. It is recorded about every 5 minutes, so take
  them at least 10 minutes apart. Caught up is about 432,000 (5 days).
- **Whether it is catching up:** while the age is above that,
  `document_retention_scanned_document_total` (add up its series) must rise
  faster over a minute than `index_retention_scanned_document_total`. The index
  job stays an hour behind the writes, so its rate is the write rate. Once caught
  up, the job scans what was written 5 days earlier, so a slower rate on a busy
  day is normal.

After the restart the age starts near 11 days and should fall for about 3 days
(an estimate). Leave the settings alone while it falls. Raise
`DOCUMENT_RETENTION_RATE_LIMIT` only if the age stops falling while still well
above 5 days: a change means recreating the backend container, about 2.5 minutes
of downtime.

Deleted rows leave space that Postgres reuses. The files do not shrink.

## What the backend can reach from inside

Mods, connectors, link previews and deploy-target readers make server-side
fetches to addresses users choose. `convex/lib/guardedFetch.ts` refuses private,
loopback, link-local and metadata addresses and calls a host name over https
only. It resolves the name once and `fetch` resolves it again, and Convex's
`fetch` cannot be told which address to use, so a name can still be pointed at an
internal address between the two. Over https such a connection ends at the
certificate check. What the address itself reaches, checked 2026-11-11:

| Target | Reachable from `convex-backend-1` | Exposure |
|---|---|---|
| Instance metadata `169.254.169.254` | answers only with a session token (`HttpTokens=required`, 2026-12), which the hop limit of 1 keeps from containers | none while both settings hold |
| Other hosts in `vpc-02f1e86a336a35ce7` | none exist; this is the account's only instance | none today |
| `codecast` docker network (postgres, dashboard 6791, pg-backup, logtail) | yes | dashboard and backend admin APIs need the admin key; postgres is not HTTP |
| Host services | only sshd on 22; Caddy has no admin listener, everything else binds 127.0.0.1 | none over HTTP |

The rules that take those ranges away from the containers altogether are in
`egress-firewall.sh` (`check`, `apply`, `remove`; `codecast-egress.service` puts
them back after a reboot). They drop traffic from `172.18.0.0/16` to
`169.254.0.0/16` and to the private ranges, apart from the containers' own
network and the VPC resolver `172.31.0.2` port 53, which the containers' DNS uses.
The instance has an IAM role, so keep them in place, and keep `HttpTokens=required`
with a hop limit of 1, which keeps containers from instance metadata by itself.

Once the Vault uses AWS KMS (docs/architecture/vault.md "Moving to the key
service"), the backend calls `kms.us-east-1.amazonaws.com` from this host's
Elastic IP, and the policies of its three keys (the Vault's, the one that signs
people in and the GitHub App's) admit that address alone. Change them all before the
address changes, or nothing opens, nobody can sign in and GitHub is out of reach. `guardedFetch` refuses KMS hosts, so no request a
user wrote reaches it from here. A KMS VPC endpoint would change the address KMS
sees: do not add one without changing the policy.

## Stopping and starting the machine

Downtime is about two and a half minutes. Do it in the overnight trough (the box
idles at 5 to 20% CPU between roughly 22:00 and 07:00 UTC).

1. Checkpoint Postgres so there is little WAL to replay:
   `sudo docker exec postgres psql -U postgres -c "CHECKPOINT;"`
2. Stop the instance. Let the OS shut the containers down; do NOT
   `docker stop` them, because an explicitly stopped container is not restarted
   on boot even with `restart=unless-stopped`. The 2026-10-23 resize stopped
   Postgres and the backend by hand and they stayed down: 5.5 minutes offline.
   If that happens, start them by name (`docker start postgres`, then
   `docker start convex-backend-1`), never `docker compose up -d` in
   `/srv/convex`, which also starts the stale compose Caddy (see Known drift).
3. Do the work, start the instance, then verify by what the stack DOES, not by
   whether ports answer: all four containers up, `pg_is_in_recovery()` false,
   `https://codecast.sh` 200, and one real query against Postgres
   (`_system/frontend/tableSize:default` on `messages`, admin key from
   `packages/convex/.env.local`).

Slow query lines in the Postgres log for the first minute after a start are the
cold cache, not a fault.

## Cost

About $8,260 a month for the instance on demand (r8g.48xlarge since 2026-12-13; $4,130 as an r8g.24xlarge, $2,500 as an r7g.16xlarge, $1,250 as an 8xlarge), plus about $430 for the volume at list price (4 TB as of 2026-12-22, with its 16000 IOPS and 1000 MB/s).
It was about $625 before the resize. Nothing here is on a reserved instance or a
savings plan yet, so the whole bill is on demand.
