# Release manifest signing

How a CLI in the field decides that `latest.json` is ours, and the order in
which that decision becomes enforceable without stranding any client.

## What is verified today

Every client, whatever its version, reads `https://dl.codecast.sh/latest.json`,
downloads the binary the manifest names for its platform, checks the SHA-256
the manifest gives, and swaps the executable. The hash proves the bytes match
what the manifest says. It does not prove the manifest is ours: the hash comes
from the same host as the bytes, so whoever can change the manifest can change
the hash beside it.

Since 2026-09-23 the canonical updater (`~/src/platform/packages/cli-kit/src/update`)
adds these checks before a download starts, and they apply to every client that
ships this code:

- the binary URL is https, on the release origin, with a plain asset path (no
  query, fragment, credentials, percent escapes or shell characters);
- the digest is a bare 64 character hex string;
- a declared size is inside the bound (512 MiB), and the downloaded file is too;
- redirects stay on the release origin and https, at most three hops;
- the download runs through `curl` with argv, never a shell line;
- on darwin, a client that is itself signed by team `WRG9THCK9Q` refuses a new
  binary that is unsigned, invalid or signed by another team; an unsigned or
  dev client keeps updating as before;
- the swap keeps the old binary until the new one is in place and restores it
  if the rename fails part way.

The installer (`packages/web/public/install.sh`) reads the manifest, takes the
binary URL only from `dl.codecast.sh`, and verifies the SHA-256 before the file
lands in PATH.

With OpenSSL 3 on the machine it also refuses a manifest that no pinned key
signed (the same shell as the watchdog's, `releaseTrust.ts`), on a Mac it
refuses a binary without our Apple team's signature, and it never replaces an
installed cast with an older one. macOS ships LibreSSL, which cannot check
Ed25519, so there Apple's signature stands in. A Linux machine without
OpenSSL 3 falls back to the checksum and says so.

The remote `reinstall` command goes through the CLI's own updater, never the
script, and the server sends it as `force_update`, which older CLIs also answer
with their updater. The updater refuses a release older than the one running.

## The signature

The publisher signs the exact bytes of `latest.json` with an Ed25519 key and
uploads the detached signature as `latest.json.sig`:

```json
{ "signatures": [ { "keyId": "cli-release-2026", "alg": "ed25519", "sig": "<base64>" } ] }
```

The client pins public keys by key id in `RELEASE_MANIFEST_SIGNING`
(`packages/cli/src/update.ts`). The verification lives in
`cli-kit/src/update/signing.ts`; the publisher side is
`cli-kit/release/sign-manifest.ts` (`--keygen`, sign, `--append`, `--verify`).

Policy, per client build:

| policy | no `.sig` | signed by a pinned key | pinned key, bad signature | signed only by unknown keys |
|---|---|---|---|---|
| no keys pinned | accept, no request made | n/a | n/a | n/a |
| keys pinned, `required: false` | accept | accept, verified | refuse | accept |
| keys pinned, `required: true` (current) | refuse | accept, verified | refuse | refuse |

A bad signature by a pinned key is refused under every policy: it is evidence
the manifest changed after signing, never "unsigned".

Anti-rollback: a client records the `released` stamp of the newest manifest a
pinned key vouched for and refuses a later verified manifest with an older
stamp. The finalize workflow only publishes the next version over the one it
replaces and stamps it with a fresh `released` (a re-run of the same version
keeps its stamp), so a recovery ships as a new version and is never refused. Unsigned manifests carry no such promise and are not checked.

## Rollout order

The invariant: a client is never asked to verify something the publisher does
not yet produce, and the publisher never stops producing what a client in the
field still accepts.

Steps 1 to 3 are done: the key is pinned since 2026-09-24. Step 5 ships
`required: true` (2026-11-10), after every release since v1.1.207 was
confirmed signed by the finalize workflow and the live `latest.json.sig`
verified against the pinned key. It needs no fleet floor: the flag lives in
the new binary, so older clients keep their own policy, and only the
publisher is bound to sign every release from here on.

1. **Ship the verification code with no key pinned.** Behaviour is byte for byte what the fleet does now: no
   signature request, no new refusal. Old clients keep updating.
2. **Create the key** (a product decision, see below). Store the private PEM
   as the repository secret `RELEASE_MANIFEST_SIGNING_KEY` and the key id as
   `RELEASE_MANIFEST_KEY_ID`. The finalize workflow starts signing every
   `latest.json` it publishes and uploads `latest.json.sig` beside it. Clients
   in the field ignore the file.
3. **Pin the public key** in `RELEASE_MANIFEST_SIGNING.keys` with
   `required: false` and release. New clients verify when the file is there
   and refuse a forged signature; a missing file is still accepted, so a
   client updated before step 2 shipped, or a release from a path that does
   not sign, still works.
4. **Wait for the fleet.** Raise `min_cli_version` to the step 3 release once
   the daemon heartbeat shows the field has moved; a client below the floor
   updates itself.
5. **Flip `required: true`** and release. From here a manifest without a
   signature by a pinned key is refused. This is the first step that can
   strand a client, so it happens only after step 4.

Rotation: generate the new key, pin it beside the old one (`keys` holds both),
release, wait for the fleet, then sign with both (`--append`) and finally drop
the old key from the pipeline and from `keys`. A client that knows either key
accepts a manifest signed by both.

Emergency recovery (a key is lost or leaked): while `required` is `false`,
remove the compromised key from the pipeline and publish unsigned; clients
accept it, which is the reason step 5 waits. Once `required` is `true`, the
recovery path is a new release with the replacement key pinned, force-updated
through `min_cli_version`; clients at the old build refuse manifests until
then, which is the intended failure mode of a leaked key.

## Key custody

Decided 2026-09-23 (sd-240): a repository secret plus an offline escrow copy,
the pattern the Apple signing certificate follows.

- Key id `cli-release-2026`, Ed25519. Public key (base64 raw), the value to pin:
  `4f1kzY89/uJGGB+hvoONtVag56qy1gOkVxhMzLdEc5M=`
- The private PEM is the repository secret `RELEASE_MANIFEST_SIGNING_KEY`; the
  key id is `RELEASE_MANIFEST_KEY_ID`. Step 2 is live: every finalize run signs
  `latest.json`.
- A release cut on codecast's own machines (`scripts/cut-cli-release.sh --runner
  codecast`) reads the same key from the Codecast vault: `cli-release-manifest-signing-key`
  holds the PEM base64 encoded to one line, which finalize's signing step decodes,
  and `cli-release-manifest-key-id` the key id. Both were copied from the escrow on
  2026-12-13 and checked against the pinned public key.
- The escrow copy is in the founder's login Keychain, generic password,
  account `codecast-release`, service
  `codecast release manifest signing key cli-release-2026`. `security -w`
  returns it hex encoded, so read it with
  `security find-generic-password -a codecast-release -s '<service>' -w | xxd -r -p`.
- Step 3 (pinning) waited until a real finalize run had published a
  `latest.json.sig` that `sign-manifest.ts --verify` accepted with this key, so
  a pipeline fault could never meet a pinned client. It shipped 2026-09-24.

The release signing key never sits on a laptop release path by default.
`deploy.sh` never publishes an unsigned `latest.json`: it signs only with a key
the person running it passes in `RELEASE_MANIFEST_SIGNING_KEY` for that run,
verifies the signature against the pinned key, and otherwise stops before
building anything. CI is the release path. The finalize workflow fails its
run when the signing secret is missing rather than leave a release unsigned.
