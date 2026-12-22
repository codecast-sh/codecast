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

Raising the cap without `0001` makes calls slower, not faster: with codecast's
functions on 24 threads, 256 in flight through a cap of 256 took 1.0 s a call
unpatched and 0.26 s patched (ct-116800).

`build.sh` builds the binaries. `assemble.py` puts one on top of the stock image
as a `docker load` archive, leaving every other layer upstream's own:

```bash
python3 assemble.py sha256:69885bae73766f625404a5425b22702341e89b43002f1d700864f8364be0d1f8 \
  arm64 /out/arm64/convex-local-backend codecast/convex-backend:157eb19-p1 backend.tar
```

The image is loaded on the host from that archive and pushed to no registry.
Before moving to a newer upstream revision, check whether it carries either
change, and drop that patch if so.
