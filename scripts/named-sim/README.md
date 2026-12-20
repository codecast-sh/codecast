# Named simulator input

For an explicitly approved **out-of-pool named-device rota**, not a replacement
for `cast sim`'s pool. Python 3, macOS, Xcode and **AXe 2.3.0** are required.
Nothing allocates, erases or silently takes over a device. Announce custody first.

```sh
export AXE_BIN=/absolute/path/to/axe
N="scripts/named-sim/named_sim.py"
python3 "$N" --name "Codecast 3" --owner session-id claim
python3 "$N" --name "Codecast 3" --owner session-id observe
python3 "$N" --name "Codecast 3" --owner session-id input -- tap -x 30 -y 60
```

Use `set -e` for command sequences. More importantly, the wrapper writes a durable
stop **before dispatch**: a failed/interrupted invocation prevents every later
wrapper input, even if a shell continues. Raw AXe bypasses this protection.
One complete input command is dispatched once. No batch, serve, retained touch,
target override, alternate device set or automatic retry. Non-secret typing uses
`input -- type --stdin`; **never use this evidence-recording wrapper for credentials**.
It does not log input argv or stdin, but AXe output/screens can contain app content.

Successful tool completion does not prove the intended app outcome. After a
failure, the wrapper settles once and reads the complete display catalog twice,
then captures a PNG. A fresh screen does **not** convert the failure to success,
prove that a gesture completed, or prove held contacts were released.
Structured error codes distinguish rejected input, uncertain input/cleanup,
actual persisted quarantine and unknown failures. No classification guesses
from error prose. AXe's one-second feed limit is unchanged: this version exposes
no supported setting for it.

## Resume after a non-quarantining failure

Inspect the returned PNG and the intended app state. `inspect` names the durable
stop; its SHA is in the failed receipt. Acknowledgment performs another bounded
read, requires no AXe quarantine, and sends **no input**:

```sh
python3 "$N" --name "Codecast 3" --owner session-id acknowledge \
  --stop-sha256 <exact-hash> --inspected
```

This records the operator's inspection, not successful execution of the previous
command. It also requires the actual common AXe lease to be free and holds it
through acknowledgment. A detached/pending or retained broker keeps the stop
blocked even if pixels are fresh. Decide the *next* action from the fresh screen;
never replay blindly. Do not remove a busy lease or a wrapper stop by hand.

## Recover an actual AXe quarantine

Recovery is a destructive **guest restart**, not proof of the old command's
delivery. Unsaved app state is lost. Get explicit recovery custody and permission
to restart first. `inspect` prints the exact quarantine SHA.

```sh
python3 "$N" --name "Codecast 1" --owner session-id recover \
  --quarantine-sha256 <exact-hash> --reboot
```

The record stays in place while the wrapper:

1. Confirms the named device and record, shuts down that guest, and independently
   verifies Shutdown plus absence of its `launchd_sim`.
2. If the common AXe input lease is busy, pins the owning broker's greeting,
   executable/build, argv, UID and process-start identity. A busy common flock
   plus a complete, unique open-descriptor inventory binds its holder; macOS
   `lsof` does not report flock's lock marker. Multiple openers are refused.
   Only that broker receives one TERM while the guest is down; no broad kill,
   SIGKILL, socket/lock deletion or input request.
3. Acquires the actual AXe common `flock`, boots a new guest epoch, and verifies
   two fresh display reads, a screenshot, expected physical panel/geometry and
   independent boot-process agreement. A final read guards the archive.
4. Saves and fsyncs proof before same-filesystem archival of the exact
   hash/inode-bound quarantine. The common lease stays held throughout.

Ambiguous identity, changed record, unknown schema, timeout or missing evidence
leaves quarantine intact. Crash before archival leaves it intact; crash after
archival has durable prepared proof. No timeout is silently widened. Only the
ordinary single-panel, `uncertainInputCleanup` schema-2 case is supported;
hinge/rotation/AX-action uncertainty needs separate review.
Broker ownership is inferred from the pinned implementation and cooperating
same-user tooling; process enumeration and the final PID check-to-signal are not
one atomic kernel operation. Exclusive announced custody remains required.

If recovery stopped after broker retirement but before boot, inspect its receipt
first. `recover … --reboot --resume-shutdown` requires the guest already Shutdown
and the common lease free; it never retires or signals a broker. A busy lease
refuses before boot. The post-retirement lock readiness budget is five seconds
of polling, not a strict wall-clock bound: each identity read has its own timeout.

State and private receipts live in `~/.codecast/sim/named/`. Save the recovery
receipt with the owning task. Then inspect the fresh screen, acknowledge any
separate wrapper stop, and perform one new neutral input. Clean the simulator
under the rota's normal procedure before `release --clean`; that flag records
the operator's cleanup declaration, not an automated browser-history audit.
Do not call a device free merely because recovery succeeded.

## Verify

`python3 -m unittest discover -s scripts/named-sim -p 'test_*.py' -v`

Tests execute wrapper, filesystem and cross-process lock code. Native process,
display and reboot boundaries are supplied explicitly in unit tests; they are
not simulator acceptance. No changes to AXe or its upstream repository.
