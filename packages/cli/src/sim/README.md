# Simulator input

Pool and named devices use the same `cast sim` custody, single-dispatch input,
durable stop and recovery path. `cast sim acquire --name "Codecast 3"` claims an
existing, uniquely named, available device **outside** the pool; it never creates,
erases or adds it to the reaper. Release existing rota/wrapper custody before
migrating. Explicit `--udid` never grants permission to change another session's
device. A live session identity wins over a shared parent PID.

Input currently supports AXe **2.3.0** (`AXE_BIN` or PATH) in the default device
set; an inherited `AXE_DEVICE_SET_PATH` is refused. One input command is
sent once. Batches, retained touches, repeat-until flags and alternate targets
are refused. `cast sim tap --hold 1.2` sends the same complete down/hold/up contact
as AXe's held tap, directly through `touch` so its verbose receipt is preserved.
Raw tap gesture variants are refused before dispatch.
`cast sim type` reads stdin when no text is passed; it does not put
that text in AXe argv. Evidence can contain the displayed app content: **do not
use this evidence-recording path for credentials**.

For an action with a known visible result, use `--expect-label "<exact label>"`.
After a structured display-stale failure with released input, Cast settles and
re-reads the display and accessibility tree, without re-sending input. A newly
visible exact label on two fresh, same-epoch reads proves the requested effect:
the command succeeds and leaves no stop or manual acknowledgment. Unrelated
changed pixels, old observations, partial cleanup or a still-held gesture never
prove delivery. Without evidence of the intended effect the result stays
unknown, not falsely successful. Normal AXe success proves input transport,
not business acceptance.
An AXe `failedBeforeInput` receipt with zero events and no cleanup is a failed
command, not stuck input: its evidence remains, but it leaves no recovery stop.

`cast sim inspect` shows an unresolved input and its private receipt under
`~/.codecast/sim/input/<UDID>/`. Read-only `ui`, `shot` and owned recording remain
available. Every later mutation, including release, is blocked until recovery;
never delete the stop or replay the uncertain command.
State follows the shared Codecast config directory (including `CODECAST_DIR`).
The Foundation temp-directory spelling is cached there across CLI processes,
keyed by selected Xcode, OS and temporary-directory identity; a warm input
command does not start Swift.

`cast sim recover --reboot` explicitly discards unsaved guest state. It retains
the ordinary AXe quarantine while `simctl shutdown/boot` establishes a different
boot epoch and fresh display identity. Only after durable proof does it archive
the unchanged hash/inode-bound quarantine. AXe then retires its own broker; Cast
acquires the actual common `flock` and re-verifies the new epoch before clearing
its stop. No PID enumeration, process signals, AXe patch or input replay.
An unknown stop without quarantine requires the common lease before reboot.
Unknown quarantine schemas remain refused. A durable reset intent precedes
shutdown: a failed boot can resume from Shutdown, and an already-created new
epoch resumes proof without another reboot. A post-archive refusal/crash retains
the Cast stop and prepared proof. This never proves the interrupted command completed.

Keep normal rota cleanup and explicit handover. Recovery alone is not a clean
release. Named devices stay outside the pool watcher/reaper. The pool reaper
shares the operation/custody locks, rechecks the current owner, and preserves
unresolved input stops rather than shutting down a successor's guest.

Bun tests live beside these modules and run in the CLI CI shards. Only actual
Darwin scratch-file flock checks skip on other platforms; those run in the
macOS CLI lane. Unit boundaries do not claim simulator acceptance.
