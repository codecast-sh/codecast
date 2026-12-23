# Our patches to the Convex backend

Two small changes to the exact revision production runs
(`157eb19fd30d085cdb5ec785fdb3574f84cabfda`, the source of the digest pinned in
`../docker-compose.yml`). Upstream main had neither on 2026-12-22.

- `0001`: an action or HTTP action loads only the modules it imports. Upstream
  fetches every module of the deployment from the module cache when an action
  starts, about 2,240 lookups through one lock, whatever the action uses. The
  module list is still read once at the start, so a dynamic `import()` sees the
  deployment the action started on even when a deploy lands meanwhile.
- `0002`: the number of HTTP requests served at once reads
  `HTTP_SERVER_MAX_CONCURRENT_REQUESTS`, default 128. Upstream has that knob and
  a separate constant of 128 that nothing can change.

Neither touches storage, so the stock image opens the same data.

Leave the cap at 128. Raising it did not help in any test, with or without
`0001` (codecast's code on 24 threads, as many calls in flight as the cap
allows, median time per call; ct-116800):

| | 128, stock | 128, patched | 256, stock | 256, patched |
|---|---|---|---|---|
| Test route that does nothing | 0.48 s | 0.13 s | 1.04 s | 0.27 s |
| `POST /cli/heartbeat` | 0.53 s | 0.44 s | 1.29 s | 0.86 s |

At 256 no more calls got through per second, and a few heartbeats failed. Those
runs also raised `APPLICATION_MAX_CONCURRENT_V8_ACTIONS` from 128 to 192; the
cap was never raised alone.

`build.sh` builds the binaries. `assemble.py` puts one on top of the stock image
as a `docker load` archive, leaving every other layer upstream's own:

```bash
python3 assemble.py sha256:69885bae73766f625404a5425b22702341e89b43002f1d700864f8364be0d1f8 \
  arm64 /out/arm64/convex-local-backend codecast/convex-backend:157eb19-p1 backend.tar
```

The image is loaded on the host from that archive and pushed to no registry.
Before moving to a newer upstream revision, check whether it carries either
change, and drop that patch if so.

## Putting an image on the host

`switch.sh` does it, detached, and puts the old image back by itself when the
new one does not answer within 3 minutes of starting:

```bash
bash switch.sh check codecast/convex-backend:157eb19-p1   # changes nothing
bash switch.sh go codecast/convex-backend:157eb19-p1
bash switch.sh log
bash switch.sh back                                       # undo later, by hand
```

Whoever watches follows `WATCH.md`, saved on their own machine first: codecast is
down while this works.

The check boots the image alone on the host first (own empty database, no
network), so one that cannot start there is refused before anything stops. It
also asks the running backend for `/version`, a query, an HTTP action and a
finished cron, and refuses if one fails, because the same four judge the new
image after the switch. Once a restored old image answers, it is never stopped
again, whatever those checks say.
Afterwards name the new image in `../docker-compose.yml` too.

Before `go`, see that the Docker daemon and the backend started when you expect
(`systemctl show docker -p ActiveEnterTimestamp`, `docker inspect -f
'{{.State.StartedAt}}' convex-backend-1`): unattended upgrades run at about
06:16 UTC, and a daemon restart takes every container down because live-restore
is off. Be done before `pg-backup.timer` at 09:00 UTC. Do not judge drift by
`docker compose config --hash`: it differs from the container's label when
nothing changed. The script asks `docker compose up --dry-run` instead.

**Expect about 2.5 minutes of downtime.** The production backend took about 2
minutes to exit on 2026-12-10, after a clean stop, and Docker reports "is zombie
and can not be killed" until it has. `docker compose up` gives up halfway there
and leaves nothing running (down 3 minutes on 2026-12-09, 5 on 2026-12-15), so
the script stops the old container itself and waits up to 10 minutes for it.
When it does not serve and does not exit, the script kills everything left in the
container, and after 4 minutes its containerd shim, which makes Docker let go.

Rehearsed on 2026-12-22 on a separate x86 machine with production's Docker and
Compose versions and a small made-up project. Times are measured from outside:

| Case | Result | Not answering |
|---|---|---|
| Good image | switched | 1 s |
| Old backend takes 130 s to exit (simulated) | switched | 131 s |
| The same, and then an image that starts and never answers | old one back at the 3 minute limit | 321 s |
| Docker itself says "is zombie", for about 40 s | switched | 38 s |
| Old backend dead, its shim frozen | shim killed at 4 minutes, switched | 271 s |
| New image never answers, and its shim is frozen too | shim killed 4 minutes into the undo, old one back | 427 s |
| Old container never stops but still serves | left serving | 0 s |
| Image that cannot start | refused, nothing touched | 0 s |
| Image that crashes only with the real settings | old one back | 2 s |
| A check already fails on the running backend | refused, nothing touched | 0 s |
| A check starts failing on both images (`LIMIT=30`) | old one back, started once, left serving | about 1 s twice |
| Settings changed since the last start, image not loaded, second run at once | refused | 0 s |
