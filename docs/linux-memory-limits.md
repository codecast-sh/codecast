# Linux memory limits

Two kinds of limits exist, both **off by default**. The hard limits below hold
all agents and Local CI to a shared budget. [Limits of one session](#limits-of-one-session)
work without them.

To turn the hard limits on for one host, put `{"enabled": true}`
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
disabled for the slice and its workloads. The hard limits set no MemoryHigh.
`agentSoftGiB` adds one to each agent session.

The three size overrides in `memory-limits.json` are optional GiB values.
`totalGiB` is used as written however busy the host is, so leave room for what
the service holds. Each must be at least 2, and `totalGiB` must leave the OS
reserve free. A value outside that is ignored with a diagnostic.

```json
{ "enabled": true, "agentGiB": 12, "ciGiB": 5, "totalGiB": 13 }
```

Set `enabled` to false to turn off limits for new launches without a restart.
A launching process can also set `CAST_MEMORY_LIMITS=off`. Both switch off
only the hard limits. The manager keeps
the active slice ceiling until the slice is recreated. New individual caps
take effect at the next launch.

Local CI waits in the usual machine slot queue for its full allowance after
subtracting current agent usage and reserving room for other CI holders.
The usual cancellation and slot timeout apply. An agent can grow after CI
starts. At the shared limit Linux can select either workload. The agent
scope allows a child to die alone. A CI kill ends its whole group.

## Limits of one session

Two optional settings in the same file hold back one agent session without
touching the others. Each works alone, with or without `enabled`.

- `agentThreads` is the number of threads a session may have, systemd's
  TasksMax. It counts threads, so an agent client alone takes 21 to 23 and a
  shell 1. At the limit new programs in the session fail with "cannot fork".
  Nothing is killed. It must be a whole number of at least 128, which leaves an
  agent client room for a shell and four programs of its own size.
- `agentSoftGiB` is the memory in GiB above which Linux slows the session down
  and takes memory back from it, systemd's MemoryHigh. Swap is off for the
  session. When the slowdown lasts, Codecast ends programs in the session, see
  below. It must be at least 2, the floor of every size here, and below the
  host's memory. With the hard limits on it must also be below the hard limit
  of an agent session, which can shrink on a busy host.

To choose `agentSoftGiB`, first run the heaviest normal job of the projects on
that host in a session, such as the whole test suite or the largest build, and
read `memory.peak` of the session's scope afterwards with the loop at the end
of this section. The peak includes file cache, so it can be more than the job
needs. Then set the limit clearly above it. On a 16 GB host a limit of 4
slowed down and ended a project's heaviest normal test, which peaks at about
7 GB. With 8 the test passed and was never slowed. The limit is for each
session alone, so two heavy sessions together can still fill such a host.

A missing value leaves that limit off. An invalid one does too, with a
diagnostic. No default is given because the numbers are still being measured.

With only these set, each new agent starts in a scope of its own under
`codecastsessions.slice`. That slice has no limit, and the scope has no
MemoryMax. `agentSoftGiB` also sets MemorySwapMax to 0 on the scope, because a
loop otherwise fills the host's swap. `agentThreads` alone sets no memory
property. With the hard limits on, all limits sit on the one
scope in `codecastwork.slice`. When the hard limits are on and the host has no
room for their slice, the session still gets its own limits. `cast queue` shows only the
hard limits, so its slice reads "inactive" when only these are set. Sessions in
`codecastsessions.slice` have no hard memory limit and are not counted in the
service, so let them end too before lowering the service ceiling.

Local CI, releases, landings, watchers, dev servers and browsers started inside
such a session leave its scope and do not count towards its limits.

The conversation gets one line the first time a session reaches each limit
after a start. For threads that is the first failed start (`max` in
`pids.events`). Crossing the soft limit is not enough, because reading files
fills the cache up to it in a healthy session. The line comes when `high` in
`memory.events` is still rising and `full avg10` in `memory.pressure` is at
least 25, so for a quarter of the last ten seconds everything in the session
that had work was waiting for memory.

### Ending a loop above the soft limit

The soft limit slows a loop and does not stop it. Measured on a 16 GB host with
a limit of 2 GB and 40 programs of 300 MB, nothing was killed, the session used
2.3 GB after 14 seconds and 2.8 GB after 110, still growing by about 5 MB a
second, and the slowed programs raised the load average to 39. With swap allowed
the loop used all 1.6 GB of free swap in about a minute. A thread limit of 20
held the programs and not the memory. The slowed agent can hardly end the loop
itself.

So when the condition of the slowdown line holds for 30 seconds without a break,
the daemon ends the branch of the session that uses the most memory, and after
each further 10 seconds of it the next. A branch is a program the agent started,
or one whose parent has gone, with everything below it. Programs that one
command left behind count as one branch. The branch is stopped first, so a loop
cannot start more, then gets SIGTERM and after 2 seconds SIGKILL. The
agent gets a message from codecast with the number of programs, their memory,
the name of the largest and the limit, and that the same program will meet the
same limit if it is started again unchanged. People see that message in the
conversation. It costs the agent a turn, which the slowdown line does not. A
session that was killed or is held to its brief gets a line instead.

The waiting of a slowed session counts in `/proc/pressure/memory` of the whole
host. So Codecast takes stalls there for a host short of memory only when less
than 4 GB or a tenth of its memory is available, whichever is more. That holds
for parking silent sessions, starting slowly and placing a session on a cloud
host. `max_memory_full_avg60` in a project's `ci.toml` holds as written. Only on
a host where `agentSoftGiB` is set does it refuse no Local CI run while that
much memory is available.

It never ends the agent or what the agent runs under. Other sessions can live in
a tmux server the agent started and in Codex's shared server, so it ends neither
of them nor anything that runs in them, a loop included. It ends nothing, and says so once,
when it cannot tell which program is the agent, when the agent itself holds more
than half of the session's memory, and when no branch uses a tenth of the limit.

A daemon that starts takes up the running sessions that have a soft limit, as
long as the setting is still there. While no daemon runs, nothing is ended.

Ordinary sessions can be large. Among 91 agents on one host the median was 40
threads and 0.4 GB, 90% stayed under 64 threads and 1.5 GB, and the highest were
150 threads and 9.8 GB. A limit of 2 GB would slow ordinary sessions there, and
could end a build or a test run in them.

Read the values of every running session, and what it has used at most:

```sh
cd /sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service
for s in codecast{sessions,work}.slice/cast-agent-*.scope; do
  [ -d "$s" ] && echo "$s" && (cd "$s" && grep -H . pids.{max,current,peak,events} memory.{high,max,current,peak,events,pressure})
done
```

`max` means no limit. Agents that have only the hard limits still show a number
in `pids.max`, which is systemd's default for any unit.

What these limits do not do:

- They do not cover commands of Codex sessions on a shared app server, which
  run outside any session's scope, or sessions started before the setting.
- The thread limit does not limit memory. A few large programs can fill a host.
- The soft limit is not a ceiling. Many sessions together can still fill the
  host, and so can programs that each leave their parent and their process group,
  because they are ended one at a time.
  Codecast pauses a branch for a moment before it ends it. If the daemon stops
  in that moment, the branch stays paused and keeps its memory.
- Slowed programs count as waiting, so they raise the load average.

## Diagnostics and limits of coverage

The launcher connects directly to the user bus under `/run/user/<uid>` and
registers the new PID before it executes the workload. If placement fails,
the launch continues with a diagnostic. Other platforms keep their existing
launch path. When Linux kills a test or tool and the agent works on, the
agent gets a message from codecast naming what was killed and the limit. Further
kills of a program with the same name within 10 minutes are only a line in the
conversation. When the agent itself is gone
the session shows the error. A Local CI kill appears in its output. Kernel
journal access lets Codecast name the victim and distinguish a shared kill
after the cgroup disappears. Without it the message can be less specific.
A session keeps its transcript and follows its existing resume path.

After a daemon restart, running agents keep their kernel limits but lose
the observer that reports memory kills and a reached thread limit to the
session. Only the watch over the soft limit is taken up again. Scope names contain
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
They deliberately exhaust small memory and thread limits after checking the kernel values.
