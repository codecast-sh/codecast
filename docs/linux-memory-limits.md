# Linux memory limits

Limits are **off by default**. To opt in on one host, put `{"enabled": true}`
in `~/.codecast/memory-limits.json` (under `CODECAST_DIR` when set).
Missing or invalid files and values like `"true"` leave limits off. Start
with offload-2 and observe it for a day before considering a wider rollout.
The user needs linger (`loginctl enable-linger <user>`), which provisioned
hosts have. Without it systemd ends every scope at the user's last logout, so
launches stay outside the limits and the diagnostic says so.

Run `cast queue` on each host. Its memory section and the `memory` object in
`cast queue --json` show the daemon service and the shared agent and Local CI
slice. Anonymous memory is the working estimate for admission. The current
charge includes reclaimable cache. The kernel enforces MemoryMax on the full
charge. The JSON values are bytes.

## Moving an existing host

Only new tmux launches, Claude and Grok SDK hosts, and Local CI stations enter
the user manager's `codecastwork.slice`. Existing sessions stay where they
started. The daemon service still holds the daemon, old sessions, existing
watchers, shared Codex app-servers and their commands, and launches that fell
back. New shared watchers, dev servers and browser processes started inside
a workload use separate user scopes outside the workload slice.

**Until Ops adjusts the service cap, earlyoom is the backstop.** The service
and the slice are siblings with independent limits. On offload-2, Ops confirmed
26 GiB for the service and zero swap. Leave that drop-in in place while old
sessions drain. Lowering it early can kill them.

1. Wait for an active slice and zero agent trees in the service. An unknown
   count means the sample could not be read. The count groups agent launchers
   and their children and excludes shared Codex servers. Check for any
   remaining heavy jobs, including detached children, and check service use
   before lowering its limit.
2. Set the service ceiling no higher than the service budget `cast queue`
   shows. It is RAM minus the largest size the slice can reach minus the OS
   reserve, which is the larger of 3 GiB and 10% of RAM. Round down. For 30.81
   GiB that leaves 12.3 GiB, or 14.7 GiB with `totalGiB` pinned at 13. Allow
   extra room for independently running services if necessary. Keep the
   existing swap and OOM settings. Codecast never edits the service limit.
3. Recheck after a manager restart or a change to `totalGiB`. Independently
   started watchers still use their own admission budget.

## Sizing and overrides

The slice gets the smaller of half RAM and RAM less the OS reserve, one extra
watcher (one quarter of RAM up to 8 GiB) and the anonymous memory in use
outside the slice by the daemon service, shared watchers, dev servers and
browsers. Every launch works this out again and raises the slice when there is
more room, so it grows as old sessions exit. Nothing lowers it while it exists.

A slice opens only with room for a Local CI run beside an agent. That is one
quarter of RAM, at least 2 GiB and at most 6 GiB. On a busier host new agents
and Local CI start without limits, with a diagnostic, until enough is free.

An agent gets up to 45% of RAM or 16 GiB. Local CI gets a third of the slice,
at least 4 GiB and at most 32 GiB. Both are capped by the slice. The largest
agent tree measured was 1.4 GiB and the one Local CI run 2.0 GiB. Swap is
disabled for the slice and its workloads. There is no MemoryHigh.

The three size overrides in `memory-limits.json` are optional GiB values.
`totalGiB` is used as written however busy the host is, so leave room for what
the service holds. Each must be at least 2, and `totalGiB` must leave the OS
reserve free. A value outside that is ignored with a diagnostic.

```json
{ "enabled": true, "agentGiB": 12, "ciGiB": 5, "totalGiB": 13 }
```

Set `enabled` to false to turn off limits for new launches without a restart.
A launching process can also set `CAST_MEMORY_LIMITS=off`. The manager keeps
the active slice ceiling until the slice is recreated. New individual caps
take effect at the next launch.

Local CI waits in the usual machine slot queue for its full allowance after
subtracting current agent usage and reserving room for other CI holders.
The usual cancellation and slot timeout apply. An agent can grow after CI
starts. At the shared limit Linux can select either workload. The agent
scope allows a child to die alone. A CI kill ends its whole group.

## Diagnostics and limits of coverage

The launcher connects directly to the user bus under `/run/user/<uid>` and
registers the new PID before it executes the workload. If placement fails,
the launch continues with a diagnostic. Other platforms keep their existing
launch path. When Linux kills a test or tool and the agent works on, the
conversation gets a line naming what was killed. When the agent itself is gone
the session shows the error. A Local CI kill appears in its output. Kernel
journal access lets Codecast name the victim and distinguish a shared kill
after the cgroup disappears. Without it the message can be less specific.
A session keeps its transcript and follows its existing resume path.

After a daemon restart, running agents keep their kernel limits but lose
the observer that reports memory kills to the session. Scope names contain
random IDs and the link to a conversation lives in the launching daemon.
Use the kernel journal to investigate kills for those agents. New launches
get observers as usual.

Codex app-server runs tool commands internally. Its approval reply can allow
or refuse a command. It cannot set a wrapper or cgroup. The optional PTY ID
arrives with command activity and is not a pre-launch OS PID. These commands
remain outside per-session limits. Codex in a managed tmux pane is covered.

The live Linux tests use disposable scopes. Run them from `packages/cli` with
`CAST_SCOPE_TEST=1 bun test src/memoryScope.test.ts` on a test host with
cgroup v2, a systemd user manager, kernel journal access, tmux and Python 3.
They deliberately exhaust small test limits after checking the kernel values.
