# Flows: a shared pool of structured ways to run a change

Sources and flows belong to the team; a project is a home for problems
(the-line-model.md LM1). The line (`the-line.md`, `the-line-end-to-end.md`) turns findings into fixed,
watched problems. Most changes do not start as a finding: a person or an agent
in an ordinary session writes them. This document makes both kinds run through
the same structured flows, drawn from one pool, so every change goes through a
process people and agents can see. Sections are FL0 onward so code can cite
them.

## FL0. A flow, and who owns it

A flow is four things: its steps (the graph a run walks), what it takes in
(the finders and projects that feed it), an on switch, and who decides at the
end. A flow that starts work by itself has an owner: the role that leads its
projects. The owner answers the flow's asks first and recommends on its cards,
through the role ladder every decision climbs (`sessionDecisions.routeFor`).

An owned flow is derived from its owner role, never stored on its own
(`web/lib/line/ownedFlows.ts`):

| Part | Where it lives |
|---|---|
| Steps | `org_roles.line_workflow_slug`, the shipped template when unset (read as "Standard"); a version per finding source by `workflows.serves` |
| Takes from | the projects the role leads (`projects.owner_role_id`, `lineRoleOf`) and the finders that file into them (`projects.line_profile.finders`) |
| On switch | `org_roles.caps.line_on`, with the role's `trust` (`lineStartsOn`) |
| Decides | the person the role's reporting line ends at; the workspace owner for protected categories (line-profile.md LP6) |
| Merge, review agent | `org_roles.line_merge`, `org_roles.review_backend` |

One role owns at most one flow. Many flows may run the same steps: every flow
on the shipped template shares it, and customizing steps copies the graph into
the project's repo. A flow is named by its owner (`/flows/<handle>`, titled
with the role's name). Flows in the pool with no owner (`change` and the
segments) are run by hand: steps only, decided by the person who answers for
the change.

## FL1. Words

| Word | Meaning | Home |
|---|---|---|
| flow | one graph in the pool: a `.cast` file the runner executes | `.codecast/flows/<slug>.cast`, a shipped template, or a `workflows` row |
| owned flow | a flow a role owns, which starts its projects' problems by itself while on (FL0) | the owner role's fields |
| whole flow | a flow that takes a change all the way to done | a flow whose graph says `kind="line"`, or the shipped `line` |
| segment | a flow that does one part of the path, such as check, eval, review, decide or ship, or prove then implement | a flow whose graph says `kind="segment"` |
| pool | every graph a team can run: shipped, the repo's, and the team's pushed ones | `cast flow ls`, the flow list on /flows |
| change | what runs through a flow: a session's own edits, a branch, a pull request, a shared checkout's pass (changes.md) | the change's record, `chg-N`: `$change_id`, `$branch`, `$worktree` |

Every flow is run, versioned, gated and drawn the same way (the-line.md).
Nothing here adds an engine, a decision rail or an evidence model. Identifiers
keep their names: the shipped slug `line`, `kind="line"`, `.codecast/line.toml`,
the `org_roles.line_*` fields and the `cast line` commands.

## FL2. The pool

A flow lives where its project's code lives, as the line does (LM6):
`.codecast/flows/<slug>.cast`, with its station prompts and scripts beside it
in `.codecast/flows/<slug>/`. A flow is versioned with the code, reviewed like
code and published to the app on push, so anyone on the team can read it.

Resolution of a flow name, in order: a path on disk; the repo's
`.codecast/flows/<slug>.cast`; a flow the CLI ships
(`packages/cli/src/workflow/templates/`); a flow published to the workspace's
pool, by slug. A repo flow named by `cast flow run <name>` runs as the
default branch has it (`origin/HEAD`, else `origin/main`, fetched first), read
through every file it pulls in: the `.cast`, the chain it extends, each segment
it names by slug and each station's `@file`. Those files are written to this
machine's flow cache at their repo paths and the run reads that copy
(`workflow/repoFlowAtDefault.ts`). The graph then agrees with the scripts its
stations run and the gates they read from the default branch, whatever
checkout started the run: a checkout cut before the flow moved, or before it
existed, still runs the current flow. The checkout's own copy runs only when it
holds edits of its own to those files (uncommitted, or committed and not on the
default branch), which is someone working on the flow. Either way `cast flow
run` says which copy runs when it is not the checkout's file as it stands, and
`cast flow show` shows the same copy. A path or a graph on stdin runs as given;
`--library` runs the library's flow. The same order holds for a segment named
inside another flow:
each published flow the CLI reads from the pool is written under
`~/.codecast/flows/<row id>/` and indexed by slug (`teamFlowIndex.ts`), so the
parser finds a team segment on this machine for a local run and a daemon run
alike. A read that names no team reads the pool of the team the directory's
listing maps it to (`cast teams map`), else the team of the person's folder
rule that governs the checkout the way the server files its sessions (a rule
covering its git_root, else a rule on another checkout of the same repository:
`ruledTeam`), else the active team (`directoryTeam.ts`), unless the directory
is established as personal. So a worktree of a mapped checkout, and a clone of
a mapped repository on another machine, read the repository's team whatever
team is active. Being established as personal takes all of these:

- The calling session, if there is one, is stamped personal (the stamp the
  web's Ship reads). A session not synced yet, and an agent with no session
  id, are not established. So are the other sessions the change comes from:
  `--session <id>`, a `--task`'s change session, and the task a session's own
  run binds to must each be stamped personal, and a `--task` or bound task
  that is a team's, or cannot be read, rules personal out.
- The server's rule on the git_root the daemon syncs stamps personal, and no
  team rule touches the checkout: none covers the directory or its git_root or
  sits inside it, and none names its repository. A person with no folder rules
  is personal only when they belong to no team; in one, the daemon stamps
  their sessions with the active team.
- No team the person is in already knows the repository
  (`workflows.workspaceFactsForCli`): from a teammate's published checkout, a
  pull request or a commit the team holds, or a member's share rule that names
  it, auto-shared or not. A server that cannot say is not personal.

A personal workspace ships through `personal` in place of the shipped `change`
(`workspacePool`): a nameless `cast flow run` and `cast flow run change` run
it, unless the repository has its own `change`, which every workspace ships
through and beside which the personal Ship is not offered. A checkout cut
before the repository's own `change` landed is refused, as for any flow it
overrides. A team's pool never offers the shipped `personal`, and a team's own
published `personal` keeps its place. The web's Ship previews the personal Ship
for a session the web reads as personal and asks for `change`, so the CLI
decides what runs and only the preview can differ (a person with no rules,
say). Session start's flows line names the Ship as `change` and leaves that
decision to the run.

The pool is the team's. `cast flow publish` files the flow's `workflows` row
under the publisher's team workspace (`workspace` is `team:<id>`, `team_id`
routes it; `--team` names another team, `--team personal` keeps it theirs),
and every member reads it: the web through `workflows.webPool` into the
`workflows` collection, the CLI through `/cli/workflows/pool`, marked as the
team's with who published it. Any other push (a run's, the web's edit) is its
owner's alone and leaves a published row where it is; a push that makes the
graph a draft or drops `kind=` takes it back to its owner. A row from before
keys stays its owner's (`workflows.backfillWorkspace`). To run a teammate's
flow, the CLI writes the row's source and each station's text under
`~/.codecast/flows/<row id>/` at the paths the publisher's checkout held them,
and runs that file. A run a member's daemon executes from that member's own
copy of a flow the team keeps in its library runs the team's flow: it records
the library's current versions, as the team's own hosts' runs do, so a machine
that pushed an old file still runs what the team saved
(`flowVersions.teamLibraryFlowFor`, sd-6638). A copy pinned to its checkout
(`cast flow pin <flow> --repo` on that account) keeps its file, and a run in
the calling process runs the graph that process chose.

The web holds no parser and reads no checkout, so each checkout reports its
repo's own flows: the session-start refresh (`stableContext.ts`,
`workflow/repoFlowsReport.ts`) sends every non-draft `.codecast/flows/*.cast` graph,
parsed with its `extends` expanded, under the checkout's git top level and the
repository its origin remote names, whenever they changed since this machine
last sent that checkout's and at least once a day (`checkout_flows`: one row per
person and checkout, read only by that person; a checkout silent for two weeks
is dropped). A repository's worktrees sit on different branches with different
flows, which is why the key is the checkout. The Ship picker reads the row for
the session's own checkout (its `git_root`), else its repository's newest, and
builds the pool in the CLI's order: those flows, then each shipped flow they do
not name, then the published ones, so it draws the flow a press runs. A
checkout with no origin reports nothing, and a teammate's picker on someone
else's session reads the repository's default branch until their own checkout of
it has reported. A team
flow never overrides a shipped one of the same slug.

A workspace has no checkout, so its Flows page, and any flow named outside a
session, reads what each of its repositories' default branches holds
(`repository_flows`, one row per workspace and repository). The same
session-start refresh reads the flows at the remote default branch's commit
through git, never the files on disk, dated by the commit that last touched a file
they are made of. The server keeps the newest, so a checkout left behind main
never puts an old flow back, a reverted one included. The
row is the team's when the reporter's folder rule shares the repository with it,
else the reporter's alone. Those flows take the place of the shipped ones of the
same slug, marked with their repository (`useWorkspaceFlowPool`). When two
repositories have a flow of one name, the first by name keeps the slug and the
other is `<slug>@<owner/name>`, each with the runs of its own repository
(`workflow_runs.repository`, stamped at create from the run's folder). While
another of the workspace's repositories still runs the shipped flow of that name,
it stays beside them as `<slug>@codecast`, with those repositories' runs. A flow or
segment the team published stays as `<slug>@published` while another repository
runs it or any listed flow of its name is another graph (a report whose repository
decides the start holds that one path, with the `facts` that sent it there, and is
compared along it), since a role's line, a
daemon's library run and Make live run the published graph whatever a repository
keeps. Runs that name its row and record library versions, or belong to a role, are
filed on it. A person's own row that running a file left, never saved to the
library, is listed so only for a repository that runs it. A published flow under a shipped name is listed so only while live. A row
nobody has reported for twelve days yields to an older report, and leaves the page
at fourteen; a shallow clone cut at the commit it reads reports nothing.
Every word in it comes from that commit: a path leading out of the repository is a
file that is not there, and a flow made of one the team published is
reported by name with no steps, so the page never says its repository runs the
shipped flow of that name. Ship through one says its approval is not known and
confirms first.

The graph says what kind of flow it is and what it is for, so the pool needs no
second record of it:

```dot
digraph review {
  graph [kind="segment", label="Review", description="An independent session reads the diff against the intent", takes="branch"]
  ...
}
```

- `kind`: `line` or `segment`. Declaring a kind is what puts a graph in the
  pool: any other graph (a probe, a trial's copy, an old template) can still
  be run by name, and is offered to nobody. The shipped `line` is in the pool
  without one, and so is every `.codecast/flows/<slug>.cast` in the repo.
- `label`, `description`: the name and the one line a picker shows.
- `takes`: what the flow needs from the change. `task` (a task with a goal and
  criteria), `branch` (a branch or worktree holding the change), or both.
- `draft`: the session an import belongs to until it is made general (FL5).

The CLI ships a starter pool: the `line`, the `change` line (labelled Ship: PR, CI beside
review, merge, deploy, FL4), the `personal` line (labelled Ship too: the documented check beside review, land on
main, the documented deploy, FL4; offered only in a personal workspace, where it takes `change`'s place, and never in a
team's), the `climb` line (FL10: hill-climbing one goal metric through its environments), the `prototype` line (new work someone asked for, with nothing to reproduce: it extends `line`, putting Shape, which writes down the real choices and whether to build code or a clickable mock, and Preview, the profile's `preview` command bringing the branch up at a live link (line-profile.md LP4), in place of the proof; on Ship it lands through the line's own rebase, ship and watch), and the segments `check`, `eval`, `review`, `judge` (FL9), `decide`, `ship`
(labelled Land: rebase, then land through the project's own ship command, the way a repository that pushes straight
to its default branch ships), `deploy` and `prove-implement`, cut from the shipped line's own station files so their
prompts stay one copy. The web reads the shipped pool from a generated
snapshot (`packages/web/lib/line/shippedFlows.generated.ts`, regenerated by
`bun packages/cli/scripts/gen-shipped-flows.ts`, checked by
`shippedFlows.test.ts`), and both sides fold a graph into its stations through
one function, `foldFlow` in `packages/shared/contracts/flowPool.ts`, so `cast
flow ls` and the app list the same steps in the same order.

A team retires the flows it does not use, its own library flows and shipped ones alike: `cast flow retire <flow>...`
(an admin's) adds their slugs to `teams.retired_flows`, which the pool read carries beside `default_flow`, and
`unretired` (`packages/shared/contracts/flowPool.ts`) drops them from `cast flow ls`, the <flows> line at session start
and the Flows page. Nothing is deleted: a run already on a retired flow keeps the versions it started on, and a library
row stays readable for its versions and as a segment a run resolves. A repository's own flow of that slug still lists.
A flow another listed flow composes (runs as a segment, or extends) refuses to retire, naming them, unless they retire
in the same command; the team's default flow (its `default_flow`, else `change`) cannot retire. `cast flow restore <flow>` with no version brings one back.
A command that changes a library (`retire`, `restore`, `pin`) takes the team named, else the one the directory is mapped to,
else the calling session's own workspace, and stops when that cannot be read (`libraryForWrite`).

## FL3. Segments compose

A node with `flow="<slug>"` (drawn `shape=folder`) runs a segment in place.
The parser expands it before anything else reads the graph: the segment's
stations join the graph under the node's id (`review__review`), its start
becomes the node's entry, and each of its exits becomes the node's way out.
The node's outgoing edges route on how the segment ended: `outcome = success`
when it reached a plain exit, `outcome = failure` when it reached a stop exit,
and `<node>.exit = <exit id>` names which exit it took. A stop exit the node
routes on keeps the segment's words for why: whatever the edge leads to reads
them as `$stop_reason` (cut to the lines that say what broke and the output's
end), and the segment's label as `$stop_stage`. A stop exit the node does not
route on ends the run, as before.

A segment names its params in `params` (`params="except above=50"`). `$except`
in its stations' words and in its edges' conditions reads the composing node's
attribute of that name (`judge [flow="judge", above=60]`), else the default
after `=`, else nothing; a segment run on its own reads its defaults. A value
is held to words, names and paths, since it lands in scripts as written.
A segment composed with a param named `dry_run` set (`drive [flow="drive",
dry_run="--dry-run"]`) lands nothing: the run never says it landed a change,
even one main already holds.

Expansion is a parse step, so the runner, checkpoints, gates, graph hashes and
the map work unchanged: each expanded station is an ordinary station with its
own hash, and a change to the segment changes the hash of every flow that uses
it. The map groups an expanded segment's stations under the segment's name.

## FL4. How a change enters a flow

`cast flow run <flow>` binds a run to one change. With no flow named it runs
the workspace's default flow (below, `defaultFlowOf`), says which, and `cast
flow ls` marks it, so instructions that say `cast flow run` outlive a rename:

| Flag | What runs | Its change (changes.md CH7) | Its task |
|---|---|---|---|
| `--change chg-N` | that change's branch, or its session's edits frozen again; a landed change resumes its deploy | that change | the one it is linked to, if any |
| `--session [id]` (the default from inside a session) | the session's own edits | the session's open change in this repository when no run of it is live, else a new one | the task the session is bound to, while it is open and in the session's workspace, else none |
| `--branch <name>` | that branch | the change that has it, else a new one; a dropped change's branch is refused | none, unless `--task` names it |
| `--pr <n>` | the pull request's head branch | the change on its head branch, else a new one | none, unless `--task` names it |
| `--checkout` | everything uncommitted in the shared checkout, a commit per session that wrote it | the checkout's open pass, else a new one | none |
| `--task ct-N` | with one of the above, that; alone, the branch of the task's one open change (or `line-<task>`); with none, from inside a session, that session's own edits | as the row it is used with, linked to the task | that task |

A second run on the same change finds the same branch and worktree. A flow that
does not say `takes="change,branch"` may name `$task_id` in its own text, so when
its change has no task one is made to carry the run, marked as a carrier and kept
out of task lists (changes.md CH8).

A session's own edits in a shared checkout are frozen the way `cast ship
checkout` freezes them (ship-checkout.md, `freezeAndAttribute`): every changed
file the session wrote since that file's last commit becomes one commit on
`codecast/<flow>-<chg-N>`, and nothing in the shared tree, its index or HEAD
moves. The upstream branch is fetched once per freeze, before the preview
(60 seconds at most, never prompting; a failed fetch reads upstream as last
fetched), so the stale-copy guard reads upstream as it is now. The commit is
built on HEAD, the base its frozen content grew from, then replayed with the
checkout's own unlanded commits onto that upstream in the object store
(`replayOnto`), so Check and Review test the change on what it would land on,
and every reviewer's diff starts there (`$diff_base`, the change's `base`,
else the remote's default branch). When the replay fails, the branch stays on the
HEAD-based commit and `change.json` records `behind`: a `conflict` (with its
paths), which Ship's rebase meets again and routes to the session, or an
`unreplayable` history (a merge commit in the checkout's own), with the
reason; `cast flow run` prints it in one line. A session's change that would
carry an unlanded commit the session did not write (another session's, or one
no session's trailer names) does not start: `cast flow run` names each such
commit and stops, since Land would ship them unreviewed as part of this
change, unless `--carry-unpushed` says to carry them (`othersCarriedRefusal` in
`workflow/unpushedCommits.ts`). A checkout already holding
upstream, or with none, keeps the commit on HEAD. A change whose every file
upstream already holds at its frozen content is `landed`: `cast flow run`
says so and starts nothing (under `--json`, `{landed, upstream}`), and a
refreeze records it and the run ends done there.
A named branch or pull request with no commits the default branch lacks does not
start a flow that lands it (`nothingBeyondMain`, `workflow/originBranch.ts`),
here or on the machine the run is placed on; a deploy, check or review of a
landed branch still runs, and so does a run resumed after its change landed.
Attribution is per file, so a file another session also wrote holds both
sessions' lines. The freeze takes only this session's lines from it
(`workflow/ownLines.ts`): each writer's Edit and MultiEdit calls replay onto
the committed file, all of them or those after one of its last three commits,
whichever widest window lands and leaves changes the frozen file holds, so a
change that landed on the file after a writer's edits does not hide them and
an edit a commit already carries is not applied twice. The cut is used when
the other writers' replays merged with the session's reproduce the frozen
file, or when a writer that wrote it since its last commit cannot be replayed
(a Write, a shell command, a Codex session) and every write of the session's
its window leaves out looks committed: what the replays leave is then that
writer's, staying in the checkout for its own change. The whole file goes in,
naming the other sessions and why, when the session wrote the file in a way no
replay follows, when two sessions changed the same lines, or when every writer
replays and a line none explains remains (a formatter's, a person's), rather
than leave out part of the change. A file
whose last commit came after the session's edits is still the session's when
they replay onto it and are still uncommitted. Credential files stay out. The worktree is the one the run's isolated stations would make (`cast ws acquire`,
same name), and `$run_dir/change.json` records the change; the runner reads it
before the first station (`frozenChangeContext`), so `$branch` and `$worktree`
are set from the start, for a detached daemon run too. A rerun on the same
change moves the branch and resets that worktree to it, and refuses when the
worktree holds uncommitted work of its own.

A checkout's change (`--checkout`, what `cast ship checkout` starts when
`[ship] flow` names a flow) is the whole shared tree's pass, planned as a ship
pass plans it (`makePlan`): a commit per session that wrote files, with the
session trailer when that session is team visible, one for files no session's
edit names, and credentials and stale copies held out. The commits are built
on HEAD and replayed onto the fetched upstream the same way (`cutChange` in
`flowChange.ts`). `change.json` records `writers`, the session that wrote each
file; the session that ran the command, when there is one, is the run's
subject. A refreeze rebuilds it from the checkout as it is now, for the
change's files, any file one of its writers now holds (a fix may add a test),
and any changed file no session's edit names that was written or moved after
the brief went out when the writers' changes explain it (a writer's shell
makes those: the lockfile of a manifest a writer changed, codegen beside a
writer's source or in a generator directory above it, a `git mv` target with
its source). Any other late file is another session's install or codegen and
is held out with why. Still a commit per writer on the same branch. A pass whose files the checkout no longer changes because upstream
already holds them has landed, and the run ends done, as a session's change
found on upstream does. One checkout runs one such pass at a time
(ship-checkout.md).

A station the subject would do (below) goes to the writers instead: the
change's files that `$stop_reason` or the expanded brief names are grouped by
the session that wrote them, and each writer gets the station's brief as a
quiet send with a line naming its own failing files (`writersNamed`,
`briefWriters`). A file is named by its path, never as the tail of a longer
one, or by a basename no other file of the change shares, standing alone or
as a location (`a.ts:12`, `a.ts(12,5)`), never inside another path. Lines that
say something failed, and those beside them, are read first; git's
`Auto-merging` lines and a test runner's header for a file whose tests passed
are never read. Named files no session wrote go to the subject, in the same
send when it is also a writer; with no subject, the station's output and
`last_error` say nobody heard about them.

Every writer's row is read before any brief goes, and a send that fails
partway tells the writers already briefed, quietly, that the run no longer
waits on them. The run waits on every briefed writer at once with the
subject's wait, each on its own copy of the run's context. A writer is not
parked, so its brief can queue behind a turn of its own: it has answered only
when a turn after the brief reached it has ended (a pin after the brief's
delivery, read from `/cli/messages/status`, or quiet reads after it; where
delivery cannot be read, the transcript growing past the brief, going quiet,
and a pin since the brief went out). A writer that pins blocked waits for a
person as the subject does. The first writer to die stops the other waits,
which hear the run no longer waits on them, and only its words reach the run. Once every writer has answered the run
freezes the pass again and goes on; the station's output names who was
briefed. A finding that names no file of the change goes to the subject, and
a run with none stops with it, as any run with no subject does. The writers
are other people's sessions in a shared checkout, so nothing parks or retires
them, nor the subject of a checkout's change.

When a run starts, `cast flow run` names the flow's stages (PR → CI + Review →
Merge → Deploy → Live for the library change flow), the same path the picker
and the run card show, from one planner (shared `contracts/flowStagePlan.ts`).

Every run binds to its change, which holds the run's identity: its approvals,
its review, its notes and its landing (changes.md CH8 to CH11). The change is
linked to a task when someone asked for the work in one, and to the sessions
that wrote it. A line run binds to its problem's task instead (the-line.md L3,
L6), since it grounds, plans and proves that problem.

### The session is the run's subject

A run on a session's edits talks to that session through its stages. The
session's conversation id is in `change.json` (`$change_conversation`), and it
is the run's spawner, since the session runs `cast flow run` itself (the Ship
button asks its agent to). A station with `backend=subject` is work for that
session: the runner sends its brief, which names what a stage found, as a
message in the session's own thread, waits for the session to work and settle
(the station wait every session node uses, `waitOnStation`), then freezes the session's
change again on the same branch and resets the run's worktree to it
(`refreezeSessionChange`). A finding names the run's worktree, so the session
may fix it there and leave it uncommitted. The runner records that worktree as a
git tree in the run's directory before the brief (`snapshotRunTree`; a restart
keeps the first record, and writing `change.json` afresh drops it), and the
refreeze commits every file that differs from it. A deletion is always carried.
A credential written there (a template such as `.env.example`, `*.sample` or
`*.template` by its content only), or a written lockfile or generated file that
neither the change's files (a branch's: all it changes off the default branch)
nor those edits make, is held out: moved into `$run_dir/held` and named in the
run's output and the next brief (`carry_held`). For a change frozen from a
checkout, a credential the session committed in the worktree refuses the
refreeze, naming the file; a branch's commits are the session's own push. The
refreeze pushes nothing (the PR station pushes the branch as it always has). On
a branch, task or pull request run the worktree must be on the change's branch,
and origin's tip is the change's, with the run's own unpushed work replayed onto
it locally: what the branch here holds over the newest commit under it that
origin is known to have held, and that origin's tip does not hold now. Origin
held its tip at the last freeze (`remote_tip`; on a run placed on another
machine, the tip it fetched to start from), what the run's own stations
pushed (`pr.json`'s heads and rebases, `rebase.json`'s chain up to the last
head origin had), what this
checkout fetched since that freeze (the remote-tracking branch's reflog after
`change.json`'s `frozen_at`; none without one), and its tip now.
Nothing origin held is replayed, so a commit a force-push or a rewind took off
origin stays off, and a commit origin already has is not applied twice. A
branch here that sits on none of those while origin moved (rebased onto newer
work) refuses; with none recorded at all, all the branch here adds over its
common commit with origin is the run's own. In a worktree the run's station
rebased (`rebase.json`), a tip origin moved to since replaces the rebased copy,
and the same rule holds: what the worktree holds over the newest commit origin
ever held, from the rebase up, goes straight on origin's tip. When origin never
held the rebase, the run's unpushed work under the last freeze goes on first,
then what was made on top of the rebase (ct-116871). A
change frozen from a checkout carries the edits on top of each later freeze
(`frozen_tip`, its files in `carried`, apart from `paths`). The worktree is
read once more before the reset; a write made while the refreeze ran is carried
on a second pass, and a worktree still changing after that is left as it is.
The branch moves only once the carry is on the new tip; a conflict moves
nothing. A failed reset puts the branch and the held files back and leaves
`change.json` as it was; it says the worktree may be partly reset and names the
commit holding the session's edits. What differed
already at the brief is the run's own stations' writing, and the reset puts it
back (ct-99118). A session that pins blocked asks a person, for the
run or for anything else it holds (its own card, a CI outage), so the run
waits for that person rather than stopping: the run's row says so
(`waiting_on_session.blocked`, its note the pin). The run's card, page, outcome
line and the session's Ship chip name the session's open card (`cast decide`
asked since the station's brief; web `lib/ship/sessionAsk.ts` finds it by the
session's conversation, never a run's own gate card or a pointer card): "Waiting
on you" with the card to answer in place when the viewer may answer it, else
"Waiting for a person" with the card or the session a press away, the pin shown
beside it. An answered card reads "Fixing" until the session's turn ends; a
dismissed or withdrawn one ends nothing, so the wait and its pin stay. An ended
run claims no wait: a killed session's blocked pin stops it with
"<station> stopped: its session was killed while it waited on a person", which
surfaces read in the past tense (older rows said "<station> is waiting on a
person"). The station's clock stops meanwhile, the wait reads
only the session's row and the run's status until its transcript moves, and
the session's next turn that ends otherwise answers the station as any turn
would. Only a cancel ends the wait (ct-101065: read as the station's stop,
such pins ended 8 of 164 Land runs, each needing a person to Ship again). A
dormant pin answers the station, unless the run's task is held back by an open
wait or a blocking task not yet closed (`taskWaiting`, parkedClock.ts): its
change is not ready, so the run holds the same way, clock stopped, its row's
note naming what the task waits on, until the session's next turn (ct-110065)
or until the wait clears, which the run reads from the task again once a minute
(`taskWaitCleared`, subjectTurn.ts): the blocker's clearing does not always wake
the session, and a session whose dormant pin named the run, not the blocker, as
its wake has nothing to wake it, so the two waited on each other (ct-115163). Only the run's own subject holds
so; a writer does not hold the run's task, so no blocker wakes it, and its
dormant pin answers as before. The session is never reported as a hand of the run,
so the run's end does not stop it as it stops hands. The runner reads the
subject's row with `include_killed` (`/cli/inbox`), so a killed subject is
still read, and sent the brief all the same: the send restarts it, and the
run's log says so. Only a subject the run cannot read stops the station.

The subject is the session that asked for the run, and a subagent (a Task
tool's or a Workflow tool's agent) is not one. Its Bash runs inside its
parent's Claude process with its parent's session id, so the CLI tells the two
apart by the transcript that holds the call (`subagentCaller.ts`): the newest
Bash call made in the 30 seconds before the command started whose text names
the command's words, in the session's own transcript or a subagent's (whose
entries carry its `agentId`). A call that does not spell the words out (a
script that runs cast, a `$VAR`) is found nowhere and counts as the session's
own, so a subagent that calls cast that way still adopts its parent.

A subagent's run adopts no session: with nothing named it refuses, a task
named alone takes no session's edits, the session the task's change came from
does not stand in as subject, and only `--session <id>` names one (and the
run's spawner with it). `--no-subject` gives a named change (a task, branch,
pull request or checkout) no subject even from the session itself. Either way
`cast workflow run` is passed `--no-subject`: the run is created
`no_subject`, so its spawner is the project lead's standing session when its
project has a lead, and its gates ask that session, else the run's own log,
never the session the task's change came from. A subagent's `cast task start`
binds no session and sets no assignee; its `cast task ready --claim` and
`cast plan bind` refuse (ct-101911).

A `backend=subject` station on a run with no subject (a subagent's, or one
started `--no-subject`) is worked by a hand of the run's own, spawned in the
run's worktree with the station's brief (a run whose worktree is gone stops
there), and the run then freezes the change again exactly as after a subject's
turn. A blocked pin from that hand stops the run, as any hand's does. A named branch, task or pull request
freezes again with no session; a change rebuilt from a session's edits cannot
have none, so the station stops. A finding goes back into the same run rather
than to a new run's push, CI and review. A checkout's change with no subject still stops at a
finding its writers did not write, since its tree is other sessions'.

Between its own stations the run does not need the session, so it parks it
(`subjectPark.ts`). Before every other station, and every minute while one runs
(Deploy's wait can last days), the runner reads the subject; once it has
settled (`done`, `dormant` or `idle`, live, not parked, not killed) the runner
asks its daemon to hibernate it, at most every five minutes while it stays
live. The daemon's parking gate may refuse (attached, mid turn, resumed in the
last ten minutes); the run asks again later. The subject stays in the inbox:
the live run is a wake the server sees (`parked_wake_kind` `run`), so a settled
subject files under Dormant until the run ends. A subject a person sent
anything after the runner began watching it, a bare "yes" included
(`last_person_turn_at` past `subject_watch_since` in the run's context), is
theirs: the run parks it no more and never retires it (Retire reads the row
again first), and notes that in the run's context (`subject_kept`), so a
resumed runner keeps to it. The run's own sends are a machine's. A run placed
on another machine sets no run wake on its subject, which then files by its
pin. A dry run and a run with no subject park nothing.

Everything the run sends its subject carries a `client_id` of its own (the
run, what it sends, and a nonce), never one built from visit counts, which
start over after a person's answer and on a resume: a second Revise brief
keyed on them was taken for the first and dropped. A runner that stops while
a subject station waits (a restart, a machine asleep) does not send the brief
again when its daemon resumes it: the station keeps the brief in its checkpoint
(`<node>.brief`: the visit, when it went, the wait under way and whether a hold
told the session it holds) and waits on that same turn. Sent again, the session
spent a turn on findings it already had, quoting the stamps of the first
review (ct-114674). A new attempt (`cast workflow resume`) sends anew. Briefs
and a gate's answer go out as quiet sends (`sendSessionMessage` `quiet`): like
a trigger's wake, a quiet send from a session leaves a hidden stash and a
snooze in place, and a closed session's close becomes a hidden stash
(`wakeHideFields`), while a killed or dismissed session still revives. So a
subject a person put out of sight stays there while it works on a failed
check, and surfaces on its own only when it pins blocked (or, for an ordinary
session a person closed, done: `pinHideFields`). A run with no session of its own sends no
quiet briefs, and its log says so. A hibernated subject is not resumed to hear
a gate's answer. A server older than `quiet` refuses the send, and the runner
sends it again plain under the same `client_id`, so a first send that did land
is kept once.

A run can wait longer than its flow lasts. When the repo's flow, as `cast flow
run` would start it now, no longer has the station a waiting run stands at, the
run is never taken up on the older graph it holds
(`packages/cli/src/workflow/goneStation.ts`). Its own machine waits for the
answer if its card is still open, then ends the run and does what was answered.
A Ship, or no gate at all, starts one fresh run of today's flow on the same task
and branch, and the task gets one comment naming the card; the approval stays on
the card, and the fresh run's landing decides whether it covers the change. Any
other answer starts nothing and goes to the session the change came from. A run
with no task or branch fails, and that session and the flow's `machine_owner`
are told.

A run that completes at an exit marked `keep_subject=true` (including `Live` on
both `change` and `personal`, plus `Deployed, unverified`, `Landed`, `Left for
you`, and `Handed to its role`) keeps the owning session alive and wakes it via
`tellSubject` instead of retiring it. For `Live`, the end message tells the
session its change is live and instructs it to monitor and validate the change
in production (checking the live surface, logs, events, or arming a soak
trigger) before pinning `done`. Because `keep_subject=true` skips runner-side
`retireSubject` and server-side `retireOnLive` is only scheduled when a deploy
goes live (at which point the session has not yet validated and pinned `done`,
and only when the team's `retire_on_live` flag is on), a session that finishes
validation and pins `done` stays until a person closes it or another pass
retires it. A completed run whose exit
(and passed stations) does not set `keep_subject` still retires its subject
once the change is live. The change
is on the default branch (`landedCommit`, fetched and decided with git), and
every deploy target its files touch runs a deploy that holds it, read once
from `/cli/deploys/targets` the way `cast flow await-deploy --once` reads it
(a change no target ships is live when it lands; targets that cannot be read
are not live, and neither is one `.codecast/deploy.toml` declares that the
server has never listed). Merged is not live: a flow that ends at its merge leaves the
subject to hear the end, which carries the deploy's reach. The subject has
settled (parked counts), and nothing it wrote differs from what landed (every
file `previewSessionChange` attributes to it reads as the landed commit or the
default branch has it; a session with no changed file left has nothing, and an
attribution that fails keeps it). Then the runner asks the server to retire it
(`cliRetireSession`, with the transcript length it read): the same kill as
`cast kill`, refused when anything would be cut off, because a kill also
cancels the session's triggers, drops its queued messages and tears down its
nested sessions. It refuses when the transcript moved since the read, a
message is queued, a trigger is armed on it, it is working or waiting on
background work, a nested session of its own is live or has a message
queued or a trigger armed (the kill takes those down too), or another run
still uses it. That is a run waiting, running or at a gate that the session
started or whose change it made (`subject_conversation_id`, which the runner
reports when it takes the run): its findings go to the session. The run that
asks is running too, so it names itself; the last run to end retires the
session. A retired subject is
not told the run is over, which would only resume it to read "done"; the exit
station's `result_preview` says it ("Retired jx7...: its change is live from
main at ..."). A subject already killed when a run completes (someone retired
it, or an earlier run did) is not told either. Otherwise the session hears the
end as below; a failed run's end message is an ordinary send that revives a
killed subject on purpose, so the failure reaches someone. It says the change
is on the default branch only when git reads it there: the sha a landing
station of the run recorded (Merge, a land segment's Merge, the personal Land)
on origin's default branch, else the branch's change found there
(`landedCommit`). Which stations ran says nothing about it: Union's onefix
calls its card's Ship answer `shipped`, long before its Land merges anything.
A station that ran out of rounds names the station that sent the last round
back and what that station said (a segment's stop exit in its own words), as
the task's card does.

The `change` flow is the ship model for every team workspace, with no person
asked on the way (a personal workspace ships through `personal`, below):

```
PR → (CI ‖ Review) → Verdicts → Merge → Merged → Deploy → Live
 ↑                       │         │
 ├──── Fix findings ←────┤         ├── Resolve conflict → PR
 │                       │         └── Retest → CI   (at most 3 times)
 │                       ├── Wait for green main → Onto main → CI   (at most 2 times)
 └──── Revise ←── Approval card ←── edits CI
```

A repository whose default branch says `[ship] mode = "direct"` in
`.codecast/workspace.toml`, and either holds no CI workflows (`.github/workflows/*.yml`
or `*.yaml`) or names its ship command (`[line.commands] ship` in `line.toml`),
lands straight onto that branch, and the same flow takes another path from its
start (`shipModeOf`, `workflow/startFacts.ts`):

```
Check → Review → Land → Deploy → Live
  ↑       │        │
  └── Fix findings, Resolve conflict, Fix CI (the session, at most 3 times each)
```

Both facts are read from the default branch as origin has it, never from a
working tree or the change's branch, so a change cannot send itself past pull
request, CI and the person's card. A repository with CI workflows and no ship
command lands by pull request on green whatever its mode says (its mode there is
only how `cast ship checkout` pushes); naming the ship command is how a
repository with CI says what guards its default branch instead. `cast ship land`
is that command: the Merge station with no pull request
(`workflow/mergeStation.ts`). Under the repository's lease it rebases the run's
checked commit onto the newest default branch, runs the before-merge steps from
the rebased tree, and pushes a fast forward; a push refused because the branch
moved is another round. What judges the rebased tree depends on the
repository's landing gate (`cast ci gate`, a switch on its CI pool, never a
commit, so a dead pool cannot block turning it off), which Land reads once a
round (`landingRound` in `workflow/landSplit.ts`):

- Gate off: the change goes back to be checked again when the default branch's
  new changes overlap it and a model judges they interact, or when a conflict
  only in generated files was regenerated (exit 3), and every before-merge
  step runs. A round that read the gate off reads it again before the steps;
  if it has come on, the round goes again under it.
- Gate on: CI on the tree that lands is the judge. Land pushes the rebased tip
  to a landing branch and asks the pool to run CI on exactly that sha
  (`workflow/landingCi.ts`), before any before-merge step goes out: only a
  pass lands. No model judges an overlap, a regenerated tree goes to that CI
  rather than back to be checked, and the before-merge steps that deploy
  nothing (no deploy target ships them) are left to that CI. The line flow's
  Rebase station (`templates/line/rebase.sh`) skips its project check too
  (it still installs when the rebase changed what an install reads) and leaves
  `$run_dir/rebase-unchecked`, naming the repository whose gate it read.
- Gate off with that mark: Land exits 3 and the change goes back to Rebase,
  which checks it even when the default branch has not moved; a pass, or a
  check no machine could run, takes the mark away. A mark for another
  repository, or a Land that reads no repository, is refused (exit 2) rather
  than sent round again.

A flow can have the pool judge the change before Land: `cast ci judge <ref>`
(`workflow/checkCi.ts`) runs the same landing CI and waits.
Land asks the same of a change that waits in line (`workflow/landBatch.ts`
`ownCi`): CI runs on it beside the wait, no batch takes it until CI has
answered, and one whose turn comes first lets a change CI passed go ahead of it.
CI tests the change on top of what the holder is landing and the landings
waiting ahead (`workflow/trainCi.ts`), so when those land as tested, its turn
finds that very commit passed and lands it with no CI run, with any behind it
that passed the same way (`landSplit.ts` `provenStack`).
The holder names the commit it is landing, its batch included, on
`land-top/<run>` until its turn ends (`landBatch.ts` `nameTop`). When the guess was
wrong, its turn runs CI on the batch.
A change granted the lease at once is judged by the landing's own run alone. So
no step of codecast's `change` waits for CI before Land. Its Ask CI step asks the
pool about the change on the default branch as the review starts (`cast ci early`,
`earlyCi.ts`) and goes on at once. Land reads the answer: a pass lands the change
with no other run when the default branch has not moved, and otherwise lets a holder
stack it at once; a red sends it back before it waits in line.
Ask CI runs the quick tests (`.codecast/quick-tests.toml`) on the change first
(`change/ask_ci.sh`). When one fails, CI is not asked, and the failure reaches the
session with the review's findings. It runs again after each fix (`fixed_ci`), and
sends the change back twice at most.
A pass holds only for the exact stack CI ran, so one a fixed change overtakes in
line is out of date. The first tested landing waiting behind the holder therefore
asks CI about itself and the tested ones behind it, on the commit the holder is
landing (`trainCi.ts` `nextBatchCi`, branch `land-next/<run>`). When its turn comes
it lands them all on that pass, or joins the run if it is still going.
A change that has come to conflict with the
default branch, or that CI finds red at its turn or in a batch ahead of it,
goes back to the session and keeps its place in line for four hours, so the
fixed change does not start again at the back. One red run sends the round to the session,
except where the default branch's own run fails the same tests; no verdict
says nothing about the change, and Land asks the pool again. With the gate off
CI does not judge it, so Rebase runs the project's check on a change its flow
has not checked, also when the default branch has not moved, and Land refuses
one no machine could check.

Before it asks CI, a Land with the gate on runs the repository's quick tests
(`.codecast/quick-tests.toml`, read from the default branch;
`workflow/quickTests.ts`): the fixed limits a change can pass on an older main
and fail on this one. They run in Land's own tree, with nothing installed and a
time limit each. The change's own rebased tip goes first: a failure is exit 7
with the test's output as the brief, and no CI run. Then the waiting landings
that rebase cleanly are stacked, up to 24 in all (`BATCH_MAX`), and the whole
stack is tested once. When it fails, halving the stack finds the landing that
brings the failure in, so two that fail only together are caught; that one
stays out of the batch, keeps its place, and gets its verdict at the front. Only a failed `expect` that the default branch does not
have blames anyone. A test that cannot run is logged and skipped for the rest
of that batch, and CI judges as before. A repository with no such file runs
none.

What that CI passed is named to the before-merge steps as
`CAST_LANDING_CI_SHA`, so `packages/convex/deploy.sh` pushes a clean tree at
that commit without typechecking it a second time under the lease.

A landing CI that fails runs once more; red twice lands
nothing and exits 7 with the brief. A test that failed again when its own job
ran the file once more (`scripts/ci/tests-once-more.ts`, "failed again when run
once more" on the job) makes that one run count as both. A red batch is split beside that second
run, so a split takes no round of its own: CI is asked for the holder's own
stack first, then the top's second run, then the longer stacks: every one of
them at once when at most seven are open, otherwise seven spread evenly over
the batch and then the ones between the last green and the first red. When the
second run passes, the whole batch lands and the stacks are dropped. Otherwise
the green stacks land, also when the second run gives no verdict, and one red
run of the top with one red stack that fails on the same test (or the same
job, when it names no test; `verify`, red in every red run, does not count) is
enough to blame a landing. A holder whose own tip CI already passed goes
alone only when fewer than four others could go with it. A run that ends without a verdict (infra,
refused, not_triggered) is asked again, three runs at most, and so is each
shorter stack CI runs on to split a batch red twice on its top. A pool that
gives no verdict in those asks or within 25 minutes says nothing about the
change: Land lands nothing, takes a new place in line before it lets the lease
go to the next landing, and exits 4 with that place kept in the run's
directory, so the graph runs Land again from there with no new check or review,
and the landings stacked behind it keep their places (`poolHold` in
`workflow/landSplit.ts`). The third such turn in a row fails the run (exit 2)
naming the pool; any verdict starts the count again. A pool host that gave a
sha back after an infra run leaves its retry to another host only while one
holds a live run on the lane; alone, it runs the retry itself at once
(`ciPoolHost.ts`). Once landed it levels the main checkout onto the default
branch, the frozen edits of a change from that checkout giving way to what
landed (`levelAfterLand`; ship-checkout.md, The level sweep). A level that
does not go through is a line in Land's log, never a refusal: the change is
on main, and the sweep's asks reach whoever holds the checkout. CI on the default branch runs again on whatever lands. Only a flow whose start routes on the ship mode reads these
files, and it reads only `[ship] mode` and `[line.commands]`, past any other
key a newer cast wrote; when those cannot be read, that flow refuses to start
rather than guess. A direct run checks and lands with the check and
ship commands its default branch's line profile names, never the working
tree's. Check runs that check command in the run's worktree (none named stops
at No check command). Review is an independent reviewer told that its approve
lands the change with nothing after it. Land (the `ship` segment) rebases the
branch onto origin's default branch and runs the ship command; with none, Land
stops and says to set one, since no pull request may land it. A rebase that
conflicts goes to the session to resolve, and a ship command that exits 7 (CI
red on the change rebased onto the default branch, so nothing landed) goes to
it with the command's brief. One that exits 8 found no review that covers the
commit it would land (changes.md CH10): nothing landed, and the change goes back
to its reviewer. There is no pull request and no Merge.

The start is decided before anything runs (`runGraph`, read by `cast
workflow run`, the runner, `cast flow ls`, the pipeline and the Ship picker's
checkout report, which marks the cut flow `decided_from`), so a direct run
carries, and its card and the picker draw, only this path; every other
repository keeps the library graph as it is. A resumed run keeps the start it
took, read from the station it stands at. A variant whose own station hangs
only on the pull request path (`cast flow edit change add lint --after pr`)
refuses to start a direct run and names it, rather than skipping it.

PR (`cast flow pr`, `workflow/prStation.ts`) starts each round: it deletes
the last round's `ci.json`, `review.json`, `merge.json` and `rebase.json` from
the run's directory, pushes the run's change branch and opens its pull
request, or finds the open one the push just updated, and writes `pr.json` =
{url, number, head_sha, branch, round}, where `round` is a fresh random nonce,
plus `reviewed` = {verdict: "ship", head_sha} when the head it pushed is one
the reviewer already said ship on. That ship is read from the server
(`/cli/workflow-runs/merge-proof`: the reviewer verdict recorded in the run's
current attempt, and its recorded station rebases), never from a file, and it
stands for the pushed head when that is the head it read or one those rebases
made from it (whose links go into `pr.json`'s `rebases`). A changes verdict is
never carried, and a resume that starts a new attempt holds no review the
server counts, so both get a fresh reviewer. It records the pull request and
that head on the run, since an approval status
reads a pull request no run reported as a bot's. A line whose own scripts open
and rebase the pull request makes the same reports itself, or its pull requests
wait on the approval status for good: `cast flow record-pr --number <n> --head
<sha>` after opening or updating it, `cast flow record-rebase --from <sha> --to
<sha>` before pushing each rebase, and its reviewer's `cast flow
review-verdict ... --mechanism <true|false>`. A report that fails is printed and
never fails the station.
A branch goes up as a fast forward, or with `--force-with-lease` over exactly
the head this run last pushed there (a branch frozen from a session's edits is
the run's own, and a session's fix may rebase someone's branch); a head anyone
else pushed is never overwritten, and a pull request from a fork stops the run
(the station pushes only to origin). CI and Review then run at
once in a fan-out (FL3's `shape=component`), Review only when `pr.json` carries
no ship: a fan-out edge with a condition runs its branch only when it holds,
and a branch passed over keeps what it last said. CI (`cast flow ci --pushed`,
which judges the head `pr.json` on disk holds, so a retest's rebase moves it)
always exits 0 with `ci.json`: the head it judged, green or not, and each
failure with its job, test, assertion, file, line and excerpt. The
reviewer is an independent session reading the line's review prompt plus
`templates/change/review.md`: it reviews commit `pr.json.head_sha`, not the
branch as it stands, records its verdict with `cast flow review-verdict`, and
pins `{verdict, findings, round, head_sha}`, the verdict exactly `ship`,
`changes` or `rejected`. A reviewer whose session dies in the fan-out is asked
once more on its own; a second death stops the run at Review never finished.

Verdicts (`cast flow verdicts`, `workflow/changeVerdicts.ts`) is given that
pin and reads `pr.json` and `ci.json`. A file is never a verdict: anything on
the machine could write one, the change's own author included, and a reviewer
moved to another machine could not. A pin of this round comes first; without
one, a ship carried in `pr.json` counts only when the server still records
that ship on that head in this attempt and CI judged a head it speaks for
(Verdicts asks merge-proof again), and `review.json` then says `reused`. The
pin counts only with this round's
nonce and the head CI judged, or a head the run's own stations rebased from
it this round (`pr.json`'s `rebases`), so neither a pin left from an earlier
round (a fan-out keeps a branch's last output when the new one holds none)
nor one on a head someone pushed since ever does. Verdicts writes the
accepted pin to `review.json` for Merge, removes the file otherwise, and
prints `{ci, review, next, why, ...}` as its last line, which the run card
reads; it shows at most ten of CI's failures, each excerpt cut, with their
count, and the brief points at `ci.json` for the rest. When origin's branch
has moved off the round's head (someone pushed while CI waited for it), a new
round at PR reviews what is there, three times at most before the run stops at
Branch keeps moving, naming the head it last saw. A pull request CI reports as conflicting
with main (GitHub runs no CI on it) goes to the session to bring up to date
(`templates/change/ci_conflict.md`). Green CI on the head PR pushed and a `ship` merge; a rejection ends at
Rejected with the reviewer's findings. What only the machine can fix runs
once more in the round, then stops at a machine end, and never reaches the
session: CI that left no `ci.json`, judged another head, timed out
(`timed_out`), or failed in its own station (a `failing` entry whose job is
`ci-station`) stops at CI never reported, although real failures beside the
station's go to the session after the rerun; a review that never arrived (no
pin, another round's or head's, an unknown word) is asked once more, then
briefed; a Verdicts station that fails stops at No verdicts. When every CI
failure also fails on main (`ci.json.blocked_by_main`), nothing is the
change's to fix: Wait for green main (`cast flow wait-main`, `workflow/waitMain.ts`)
parks until the default branch's own CI is green at its head, saying how long
it has waited against its 4h deadline, then `cast flow pr --rebase` puts the
change onto the new main, pushes it and records the rebase as Merge records
its own (`workflow/rebaseRecord.ts`, on the server and in `rebase.json`, whose
every link Merge checks is a real rebase), keeping the round and its review,
and CI runs again. It waits at most twice a run; past the deadline the run
stops at Main stayed red, naming main's red jobs, and the session is never
briefed for it. A change that edits CI (`ci.json.ci_changed`) is one CI
cannot vouch for: when CI is green and the reviewer says ship, the run comments why on the task and asks the `decide`
segment's approval card; Approve merge merges it (Merged), Revise briefs the session with the person's
note, Drop ends the run, and a run with no session behind it stops at Needs a
person. The answer stamps the card with the CI files the change edits, as the
CI station recorded them on the server (`ci_verdict.ci_files`). A person's
Approve merge on such a card holds for the task's later rounds and runs, through
review fixes, CI fixes, conflict resolutions and rebases, and those merge with
no card. The card comes back only when a person answered Revise or Drop (or
dismissed an approval card) on the task after it, when a run of the task merged a
change after it (each change on a task needs its own approval), or when the change
now edits a CI file the approved one did not; editing the same CI files more
asks nothing. The server decides this from its own record
(`convex/lib/ciApproval.ts`, read through the merge proof), never from a file in
the run's directory, and anything it cannot read asks. A CI-editing change CI
finds red goes back like any red. Anything
else is one brief to the session (`templates/change/brief.md`) carrying the
reason, the failures the change causes and the review, and with no session
behind the run it stops at Found work with the same reason. The reruns are
counted in `pr.json`, so each round gets its own. Merge (`cast flow merge`)
reads `ci.json` and `review.json` and prints the sha it put on main; on
success its station's output is `merge.json` alone, and Deploy is reachable
only on `outcome = success and merge.json.sha`, through Merged, a step that
prints the sha. Merged's id is `landed`, which the runner reads as the change
being on main, so a deploy that fails after it tells the session its change
landed. A conflict is Merge's exit 1 with its conflict line ("… conflicts
with …") or its stale-tree line ("… rebuild the change on …"), briefed to the
session (`templates/change/conflict.md`). A merge main moved under, where the
two diffs interact, pushes the branch rebased and records the rebase the same
way; Retest (`cast flow pr --refresh`) keeps the round and its review only
when origin holds exactly a recorded rebase of one of the round's heads,
records it in `rebases`, and runs CI again, at most three times before the run stops at Main
keeps moving. Any other head on origin (someone pushed) exits 4, and a new
round at PR reviews it; `--rebase` does the same. Any other end of Merge
stops at Not merged with its output. When the session's fix lands on a local
branch that lags such a rebase, PR replays the new commits onto origin's
branch before it pushes. Every way back to the session returns to PR, so what
merges is exactly the commit CI and the reviewer passed, never the session's
live edits. Each way back has `max_visits=3`; the fourth visit ends the run.
For Fix findings a visit is a brief that asks for a code change, as Verdicts'
`fix` says: CI judged the pushed head red with anything other than failures
main also has (a red naming no failure counts too), or this round's reviewer
asked for changes. A brief only for a review that never came enters along a
`free_visit` edge (`max_free_visits=3`) and spends nothing; past three such,
each spends a visit like any other. The run card's round counter is Fix
findings' visits as the runner reports them, the same count.

A subject station marked `hold_unchanged=true` (Union's Fix findings and
Revise) does not send back to be checked a change its session's turn left as it
was. CI, the review and the panel would only find the same again, so the station
sends the session one message that wakes it, saying it holds and how to go on,
and waits on its next turn, under the task's blocker when it has one. It goes on
once the change moves, or once the session comments on the task after the brief
(any comment but a progress note) saying why it should be checked as it is,
which the next review reads. A session that never takes that turn is stopped as
a quiet hand is, its stop line closed with `; held unchanged:` so the run's
report says it held (`HELD_UNCHANGED` in `lineWords.ts`). A run with no task
does not hold, since only a change could release it (`subjectHold.ts`).

The session hears how the run ended (done, or stopped where and why)
in its own turn. A run on a task, a branch or a pull request started from inside a
session has that session as its subject too (`callingSubject` in
`flowCommand.ts` writes it into `change.json`): the session fixes the change by
committing to the branch (pushing, for a pull request), and the run reads the
branch again rather than freezing edits (`$change_return` in the briefs says
which). Started from a plain shell (say over ssh on another machine), its
subject is the session the task's change came from (`change_session` on
`/cli/work/get`): the session bound to it, else the newest live session that
handed it off (`cast task handoff`). A run with no spawner asks its gates from that session, so the card opens where
the work is rather than on the run's own log. With neither, it has no
subject, and its first fixable stop ends it with what the stage found.

A check the machine could not run (LP4: the check exits 2, say no test
database could be built) is not a finding about the change. Check routes it to
its own exit, `Not checked here`, marked `machine=true`, and a flow built on
the segment sends that exit to a stop of its own rather than back to the session. The runner
returns the task to in_review, posts the reason as a note (not a blocker, so
the task's followers are not notified), and the run's owner hears it: its
subject session in the run's end message, else the person whose account ran
it, through a note posted `to_owner`.

A typecheck the machine has no memory for is the one such check that moves
rather than stops. Codecast's own check (`scripts/flow-check.sh`) asks
`cast check --elsewhere`: what this machine's admission refuses (no room for a
program's learned size, or still queued when the queue's wait runs out), or
could not finish in time, or lost to a watcher that died, is checked through
`cast run` on a host that has the room, and that host's verdict is the Check's.
In time means 20 minutes for one project and 25 for all of them, since they are
asked in turn: the ones the 25 run out for go to a host unasked, unless a
watcher here already has their answer. The watcher here whose pass outlived the
wait is then stopped, unless that pass ended meanwhile or someone else asked for
it. A program this machine could not hold even with every watcher stopped waits in
no line here: it goes to a host at once, while the rest are checked here. A
machine with no host registered, or whose every host is full or silent, adds one more, one
at a time until one has room (`adoptForCheck`): another machine of the same person, never a teammate's, that is a running AWS
host with its SSH already open. Nothing is started, rebooted or opened for it.
Each is saved for typechecks alone (`~/.codecast/browser/check-hosts.json`), not in
the host registry, so no login, home mirror or session goes there. The run's
output names the machine, the host and the undo (`cast hosts rm <id>`, which is
remembered), and with no AWS access there the stop says so. Where cloud hosts
are turned off, nothing is added or sent, and the stop gives that as the reason. Hosts share one 20-minute budget per ask. With no verdict anywhere,
flow-check asks again a minute after the last ask began, at once when that ask
already waited longer in the queue, so a full machine waits for room, and
a slow pass (exit 75 with `--elsewhere`, 124 without) gets longer to finish,
rather than ending the run. Its asks also let the program that stands first in this
machine's queue stay past the 3 minutes while a first pass runs, up to 6 more.
Its place is kept between asks while the waiting flow lives, and released when it ends.
All contenders see its active project at that holder's oldest kept place; the run's page says "First in line"
meanwhile. A `cast check` something killed is asked again the same
way (a watcher that died, a missing tool or an exit it does not know gets one more
ask only). Codecast's own change flow runs none of this: its CI pool typechecks the change
at Land. A flow whose Check waits says so on its station while it does (`cast flow
waiting`): the run's page shows the wait and the asks so far, and the step's
output ends with how long it waited. The line names what the program needs beside what each
machine has free. When the review of the same round asks for changes while the typecheck is only queued, the wait ends there: the run goes
to Fix findings whatever the typecheck would say, so the check is stopped, its place in the machine's queue is free, and
the brief says the typecheck did not run (`workflow/queuedStop.ts`). Queued means no part of it works: it is between asks,
or in this machine's queue with nothing sent to a host, and no pass that outlived its ask is still compiling here or on
a host. A host's pass counts until its project passes, since no later ask reads it again. After an ask that was killed nothing counts as queued until the next one has looked. The brief names the projects that had passed. While that holds a file is there (`CAST_STATION_QUEUED`, passed on as
`FLOW_CHECK_QUEUED`), which the check takes away before it starts and the runner takes to stop it, so only one of
them can: a typecheck that has started, or that a host has, finishes. An approval, a rejection or no verdict stops nothing, and the
next round typechecks as usual, with the place in the queue its first ask had. Only when no machine could hold it even when empty does it stop at once, with those numbers; a
machine it could not look at (a failed lookup, one that is stopped or silent) is waited for. Type errors found on any
machine fail the change, whatever the hosts say of the rest: found here, they also cancel the run on a host and add none. When a queue stayed full, the line before
the stop's says how many live watchers held it, how many were mid-pass, and how
many were idle. At its own deadline, short of
the station's timeout (an hour in the check segment), it stops any ask still running and exits 2 itself, because a
Verify the runner kills reads as a failed check; the stop's last line names
each host tried and why, so it says where the person would have to make room.

A stop of the pipeline every change goes through (main stayed red, CI never
reported, a deploy stuck or failed) is marked on its exit
with the breakage it names, `shared="main_red"` (lowercase letters, digits and
`_`; a bare `shared=true` names it by the exit's id); a segment exit's mark
rides onto the step a flow routes it by. Only such a stop records a
fingerprint, `flowstop:<repository>:<breakage>`, and files a held `flowstop`
signal (convex `flowStops.ts`). The key holds no flow, so every flow composing
one segment, and every exit naming one breakage (the change flow's `mainred`
and `mainred_again`), meets in one cause. Once the same breakage holds runs of two different tasks,
it opens one cause: it goes to the session or person whose change broke the
pipeline (the judged culprit of a red main, else the change that hit the stop
first), Ground and the line leave it alone, and each stopped run's task waits on it. When it closes, each
run it still stops resumes at the station its exit names in `resume=` (the
change flow's pipeline stops name PR: a resume is a new attempt, and Merge
clears only on that attempt's CI and review), else at the station that failed
(never a segment's exit step): queued where a line's sweep carries out the queue, else at once on its
machine. A run that cannot go on stays failed, with a note on its task saying
why: its pull request was closed, its machine was removed from the account, or
(for one resumed at once) its machine is offline. Its machine fails it again
when it finds the checkout gone, or finds closed a pull request codecast has no
row of. Dropped as another problem's duplicate, its runs wait on that one. A
stop about the change itself (a rejection, findings, a conflict) is never an
incident, however alike its words read across changes, and neither is
congestion (main keeps moving, a merge turn not won): nothing is broken, and
each change resumes on its own.

Every comment a run posts goes through the run's own primary session, so it is
signed by the run in its flow's label ("Ship run"), and so are its notifications
(`lib/actor.ts` kind `run`); the stop words carry `$<station>.summary`, the
check's failing steps in one line, and the comment links the run's page for
the full output.

### Merge: the station names the sha that landed

`cast flow merge --pr <n> --branch <branch> --dir $run_dir`
(`workflow/mergeStation.ts`) is the change flow's Merge station. It reads
`ci.json` and `review.json` from `$run_dir` and nowhere else, and refuses
(exit 2) unless CI is green, `ci.json` names the `head_sha` it tested, and the
review said ship on a `head_sha` it names. A pull request whose head is not
CI's sha, because something was pushed after CI, goes back to CI (exit 3)
before anything is stamped. That sha is the one `--match-head-commit` pins, so
only the head CI tested merges. It must also be the head the reviewer read, or
one a chain of the stations' own rebases leads to from it (R to X to Y). Both
come from the server's record for this attempt
(`/cli/workflow-runs/merge-proof`), never from review.json or rebase.json. The
station checks each link against git before it trusts it: with B the
default-branch commit `to` sits on, `git merge-tree --write-tree` of B and
`from` over their merge base must give exactly `to`'s tree. Any other head,
or a link that fails the check, is refused (exit 2) with "it must be reviewed
again". The station then stamps the
run cleared by its own graph (`orgLineMerge.clearForMerge`) for that head.
The server accepts the stamp only when it holds these from this attempt, from
stations that lead to Merge (the-line.md):

- the green verdict `cast flow ci` recorded for that head from its running
  station;
- the reviewer's ship, recorded by the reviewer's own session with `cast flow
  review-verdict`, on that head or on one a recorded rebase chain leads to
  from it;
- when the change edits CI's own config (`ci.json`'s `ci_changed`, sent with
  the stamp and in the CI verdict), a person's approval of the task's CI edit
  that still holds for it (above). Without one the station exits 2 with "this
  change edits CI; a person must answer Ship".

The files in `$run_dir` are what the graph routes on, and the server's record is
what authorizes. Both protect against confused or mistaken agents and stale
state. Neither protects against a process holding the owner's token, which
could push the default branch directly anyway. The station asks `/cli/line/merge/check`, and refuses
with the server's words when nothing authorizes the merge. It never passes
`--admin`.

Two holds keep deploys and merges in order:

- **The checkout's merge lock** (`<git common dir>/codecast/merge.lock`;
  `workflow/mergeScratch.ts`), from the rebase to the landed sha. It orders
  stations on one checkout. It is a file made with O_EXCL that names its
  holder's pid and that process's start time, so a pid a reboot reused holds
  nothing. A lock whose holder is gone is removed only under a takeover claim
  (one waiter at a time), and only if it still holds what was judged gone.
- **The repository's lease on the server** (`repo_leases`,
  `convex/repoLeases.ts`, `land/repoLease.ts`), from the first before-merge
  step to the landed sha. It orders stations and `cast ship checkout` (from its
  first before-push deploy to its push) on every machine. There is one lease
  per repository, whichever workspace takes it, since every workspace connected
  to a repository deploys the same production. Taking it needs access to the
  station's run workspace, so it never depends on how many teams connected the
  repository; `cast ship checkout`, which has no run, needs the repository's
  team. A holder renews it every minute, and it lapses ten minutes
  after the last renewal. A renewal extends only the holder's own row and never
  takes a lease back. A station that finds it held waits and names the holder.
  A holder counts the lease lost when a renewal is refused or none has
  succeeded for five minutes.
  The station asks the server outright before each step and before the merge,
  and refuses (exit 2) when the lease is no longer its own.

The station works in a worktree with a fixed name under the main checkout,
`land-place-1`, or the next number when that one is in use or not as the last
landing left it (`workflow/landPlace.ts`). The next landing uses it again, so
its setup (env files, `bun install`) runs only when a step will run. It copies
the env files the landing's own commit lists afresh each time, removes one of
its own whose source or entry is gone and stops the landing when a copy fails
(`workflow/landCopies.ts`; a file it did not put there is never touched, and
keeps the place out of use when it is in the way), and installs unless the last install there finished
and read what an install reads now. The workspace state marks
it as the station's own (`purpose: land-place`). It is released afterwards, and
stays. On SIGTERM it is released only once the
running step's whole process group has stopped, which boots out deploy.sh's
launchd job; a step that will not stop leaves its tree in place. A
place with uncommitted files, at a commit the landing did not record, or with a
process working in it stays where it is, and the log names it. At its end a
landing puts back only the tracked files its own steps write (those
`.codecast/generated.toml` lists, and a lockfile its install rewrote); with any
other edit in it the place is kept whole. No station
removes a tree, and the `merge-scratch-*` trees of earlier releases are never
touched. Each round
fetches the default branch fresh and rebases onto it. A conflict only in
files the default branch's `.codecast/generated.toml` lists (each set with the
command that writes it) is Merge's own: it takes the default branch's side,
runs their generators over the rebased tree and commits the result. That tree
is generator output CI never ran, so it never merges from there: Merge records
it as a rebase of the head and pushes it (exit 3), and Retest sends it to CI.
A direct landing with the gate on instead goes on with it, and the landing CI
runs on that tree before it lands.
A recorded rebase whose plain merge conflicts only in files the default
branch's list names, and that differs from it only in those conflicted files,
passes Merge's check once their generators, run in a worktree of it, write
exactly what it holds (it fails closed when they cannot run). The reviewer's
verdict then covers it, and the next Merge merges it once CI is green. A generator that
writes outside its listed files, or moves the tree's HEAD, refuses (exit 2);
what the tree's own setup writes is not counted. Any other conflict exits 1,
naming the files and the default branch's commits that touched them, and so
does a generator that fails. So does a
change that would set the default branch's recent work back (a stale copy
built on an old tree, lineMerge's `undoneChanges`): the line names each file
with the commit it would undo and says to rebuild the change on the default
branch, which the change's session does as well as anyone. When the
default branch changed one of the change's files since `ci.json`'s
`tested_main_sha`, a model judges whether the two diffs interact (except in a
direct landing with the gate on, where the landing CI on the combined tree
decides and the change stays at Land). It runs on
the call node's path, `/cli/model/call`, with the diffs fenced as untrusted
data. Interacting, or no answer, records the rebase as a link from the head CI
tested to the rebased head, on the server and in `$run_dir/rebase.json`
(`recordRebase` in `workflow/rebaseRecord.ts`, which the PR station also uses
when it rebases while waiting for main). It then pushes the rebased branch and
exits 3. The run goes back to CI on a head the
review still covers. Files the default branch did not share merge without a
retest.

The before-merge steps are the `[[ship.deploy]]` steps with
`stage = "before_push"` that the default branch's own line profile names (read
at the commit the change is rebased onto, so a change never decides its own
deploys), whose `when` globs match the change's files. They run from the
rebased tree (codecast: the typing guard and `packages/convex/deploy.sh`, from
a tree that holds origin/main). In a direct landing with the gate on, only the
steps a deploy target ships run (codecast: `deploy.sh`); a step no target ships
is taken to be a check the repository's CI runs, and is skipped. So a check step
added here must also run in CI (the typing guard's tests are in CI's web
shards), or it stops running once the gate is on. Any of these starts another round on the new
default branch, up to three:

- the default branch moves before a step;
- it moves while a step fails, as deploy.sh refusing a tree that is BEHIND does;
- it moves under a step's paths while the step runs.

A step that fails otherwise exits 2 with its output's tail. Once a step has
gone out, production must not keep a backend the default branch lacks. So any
exit that merged nothing first sends those steps again from the default branch
as it is then, still under the lease, records that deploy, and says so: "nothing
merged, so backend went out again from main at <sha>". If the lease was lost
and cannot be taken back, the line says exactly what is deployed instead.

The merge is `gh pr merge --squash --match-head-commit <ci.json's head_sha>`.
Its body lists the branch's commits and keeps each distinct
`Codecast-Session` trailer, so `cast blame` still finds every session. The
station prints the PR's merge commit only once origin's default branch holds
it, reading again for about ten seconds while GitHub's replicas catch up. If gh
reports a merge whose commit the default branch lacks, it exits 2.

When the landed commit differs, under a step's paths, from the tree that step
deployed, the step runs again. That happens when the default branch moved
after the last check, or when the squash differs from the local rebase. It runs
from the default branch as it is then, which holds the landed commit (deploy.sh
refuses a tree behind main), and the tree is set up again when dependencies
changed. The station writes `$run_dir/merge.json` = {sha, pr, url} and records
the merge on the run (`/cli/line/merge/record`) as `cast line merge` does. It
records each step's target as deployed at the sha it went out from, through
`/cli/deploys/ship-pass` as `cast ship checkout` does (deploys.md DP11), so
Deploy finds the backend live. merge.json is written the moment the merge
lands, and a station stopped after that point still prints the sha and exits 0.
A rerun that finds the pull request already merged sends the before-merge steps
its commit calls for again from the default branch, since the attempt that
merged may have died before it could. A crash exits 2 with `station crashed:
<error>`, so exit 1 always means the change must be rebuilt on the default
branch.

`cast flow review-verdict --verdict <v> --head <sha> [--round <r>]`
(`flowStations.ts`) is what the reviewer's session runs to record its verdict.
The session names itself from its own environment, as every `cast` command run
inside a session does. The server finds the running run and the reviewer node
(composed ids such as `review__review` included) whose reported session is
exactly that session in this attempt, so the prompt needs neither the run nor
the node. `--run` and `--node` are there only for a session that is the
reviewer of more than one.

A lease lost after a step went out may mean another holder deployed over it.
Before exiting, the station waits up to fifteen minutes to take the lease back,
then sends main. A station stopped while it sends a step again says, on the way
out, that production may run a backend the default branch lacks.

### Deploy: the run takes the merged commit live

`change` ends at Deploy after Merge, and a flow built on the `ship` segment after
Land; `personal`'s Deploy is a station of its own that reads no targets (below). The `deploy` segment is one station
with `parks=true`: while the run stands there it holds no machine slot and no
session. The station runs `cast flow await-deploy --merge $run_dir/merge.json`
in the run's worktree. It starts only from the sha Merge wrote there, else the
merge recorded on the run (`run.merge.sha`, which `cast line merge` writes
without a merge.json): with neither, or a sha that is not on origin's default
branch, the run stops at once at Not merged. The `ship` segment writes the same file. After Land's command exits
0 it runs `cast flow landed`, which finds the commit on origin's default branch
that carries the branch (the tip itself, a squash whose files read as the
branch left them, or the first commit a replay already holds, where merging the
branch in changes nothing; a change that only deletes files needs one of the
other two, since main may have moved them) and that the
branch changed something of its own since its fork, read before the land
command ran and kept in `$run_dir/since`. A profile ship command lands what the
run's worktree holds, so for one both are read there: the fork from the
worktree's HEAD before the command, and the landed commit from its HEAD after,
named for the branch checked out there. The run's branch name need not resolve
where the station started (sit's ct-102776 read an empty fork from it and
called a change it had just pushed and deployed "not on main"). It records that commit on the run as
its merge through the record `cast line merge` and the Merge station use
(`/cli/line/merge/record`), as an observed landing: only the run's own runner
may make it, it spends no merge allowance, says nothing on the task, and fills
an empty `run.merge` only, never one the Merge station recorded. So
`run.merge.sha` is the one landed truth whatever path landed the change; a
record that fails is logged and Land goes on. With none, Land fails at Not merged ("Land reported success but
<branch> is not on main: nothing was merged"), so a land command that never
committed can never send a run on to Deploy. Without a ship command, Land's
`cast ship run` only starts Ship's session, which merges the pull request
later: Land waits up to an hour for that merge, naming the pull request on the
card, and a pull request still open then ends Land at Not merged (the ship
script's exit 5, which `line` and `prototype` take to a plain end instead, since
the pull request's own session goes on landing it) with a
progress note naming it and saying this run will not deploy the change, not a
blocker. A known cost: Land does not park, so that wait
holds a machine slot for up to the hour. Rebase's already-landed exit writes the file too,
for the commit that already carries the change, starting from the fork Land kept
(after a fast-forward the branch's fork is its own tip), else the commit the run
froze the change on; with neither it writes nothing, since a branch with no
commit of its own also sits on main. Of the targets the change's
files touch (`cast line deploy targets --json`, deploys.md DP10 to DP13) Deploy
sends the `release` ones (`send` defaults to release, the library's default),
waits on the `push` and `auto` ones, and only waits, a day by default, never
sending, on `press` targets and the line profile's own deploy target, which a
person sends (deploys.md DP15 has the rules): the run ends Live only
when every touched target carries the change. A flow whose
deploys a person sends composes it `deploy [send=""]`: it sends nothing and
only waits. A target is live once a deploy recorded live has a sha the merged
commit is an ancestor of, decided with git in the worktree; the first such
deploy is the dp-N that took it live. While it waits, the card shows each
target with what it waits for, how long and its deadline (`cli: dp-13 sending
1a2b3c4 (12m of 45m)`). When every touched target is live it prints `Live: <sha>
on <target> dp-N, ...` and the run ends there; the session's end message
carries that line. A failed deploy ends the run at Deploy failed with the dp-N
and its note. A target past its `deadline`, or the wait's cap (the longest
deadline and an hour), posts one blocker on the task and ends the run at Deploy
stuck. A change no target ships passes at once. A flow that composes the segment may name targets
the change does not wait for, `deploy [flow="deploy", except="aivery-operator"]`:
one held back on purpose, whose live sha is not where the change's watch should
start; it still holds the targets that go after it. Union's fix flows end this way: Merge, then Deploy, then Watch, so a
cause closes Done and starts its watch only once production runs it, and a
failed deploy leaves it In Review with a blocker.

A segment declares the attributes it reads with `params="except send=release"`
in its graph line; `$except` in its stations is the composing node's attribute,
else the default written after `=`, else empty. The value lands in a script as
written, so the parser holds it to words, names and paths.

While the session works, the run carries `waiting_on_session` (`node_id`,
`conversation_id`, `since`, `note`: what was sent, cut short), cleared when the
session settles or the run ends; each node status carries `visits`, against
the graph's `max_visits`.

### Personal: Ship from the project's own docs

A personal workspace (FL2) ships through the shipped `personal` flow
(`templates/personal.cast`, labelled Ship): what a person shipping their own
project does by hand. It opens no pull request, waits on no CI, needs no merge
authority and raises no card, a change to `.github/**` or `.codecast/**`
included: the independent reviewer alone vouches for those. The check and the
deploy are what the project's docs say, read again every run.

```
Round → Find check → (Check ‖ Review) → Verdicts → Land → Landed → Deploy → Live
 ↑ │                                       │         │                 ├→ Deployed, unverified
 │ └─ Resolve conflict ─┐                  │         │                 ├→ Landed
 ├──────────────────────┘                  │         │                 └→ Fix deploy → After the fix ─→ Deploy
 ├──── Fix findings ←──────────────────────┘         │                                    │
 ├──── main moved (at most 3 times) ←────────────────┘                                    │
 └──── a fix in the repository ←──────────────────────────────────────────────────────────┘
```

Round (`personal/round.sh`) opens each round in the run's worktree: it aborts
any rebase a Round cut off earlier left in progress, fetches origin's default
branch, empties the worktree of anything a station left in it, rebases the
change onto that branch, and prints `round.json` = {round, head_sha, main_sha,
verdicts_at}, `round` a fresh nonce, so Check and Review judge exactly the
commit Land pushes. A conflict (exit 1) is briefed to the session (Resolve
conflict); a change with nothing left above the default branch (exit 4) goes to
Left the run (below); any other failure stops at No round.

Find check, once a run, is an agent session that reads the docs in the change's
tree, in order: CLAUDE.md and AGENTS.md at the root and below, the lines of
`~/.claude/CLAUDE.md` that name the repository or a class it belongs to,
`.codecast/deploy.toml`, `line.toml` and `workspace.toml`, README.md, then
scripts plainly named for the job. It runs nothing and invents nothing. It pins
`{outcome: found|skipped, note, commands: [{run, cwd, source}]}`, each command
with the doc line that names it; nothing documented is `skipped`, its note
saying what it read. An answer the run cannot read stops at No check found.
Check (`cast flow check`, `workflow/personalCheck.ts`) runs each command in the
change's tree and writes `check.json` = {outcome, note, results}, each result
with its exit code and its output's end (the whole in `check-<n>.log`). The
exit codes decide: `pass` only when every command exited 0. Check runs nothing
in a tree that is not at the round's head or holds changes of its own, nor a
command whose directory is outside the tree, that `cd`s out of it, or that
names the person's checkout by path: the station exits 2 and the run stops at
Check did not run.

Review runs beside Check: the line's review prompt, included whole, plus
`personal/review.md`, which reads `git diff <main_sha>...<head_sha>` and pins
{verdict, findings, round, head_sha}. Verdicts counts the pin only with this
round's nonce; with none, the reviewer is asked once more in the round, then
the run stops at Review never finished. A `ship` beside a passing or skipped
check lands, so a project with no documented check lands on the reviewer's
verdict alone. A red check or `changes` is one brief to the session (Fix
findings, carrying `check.json` and the review); a rejection ends at Rejected.

Land (`personal/land.sh`) pushes the round's head straight to origin's default
branch, only while the worktree still holds it and origin has not moved since
the round. A moved main, or a push refused because it just moved, opens a new
round (exit 3), at most three times before Main keeps moving; a push refused
otherwise (a protected branch) stops at Not landed. Before it pushes, Land
writes the head it sets out to push (`land-pushing-<run>`), and once origin
holds it, the head it pushed (`land-pushed-<run>`). A push whose answer is lost
is a landing when origin holds the head; when origin cannot be read, or a push
cut off is not on origin yet, the run stops at Landing unknown, and a resume at
Land records the landing or pushes again. A Land its station cuts off is read
from those two markers (Land cut off): pushed stops at Land cut off, saying the
change landed, for a resume to finish; set out to push stops at Landing
unknown; neither stops at Not landed with Land's own output. The head on origin by a push this run did not make goes to Left the
run (exit 4). `cast flow landed` then records the commit on origin as the run's
merge, an observed landing that spends no merge allowance (Deploy, above); a
record that fails stops at Landing not recorded, saying the push succeeded.
Land brings the person's checkout up to it with `cast land level --ref-last`,
which keeps every local edit and moves the branch last, when that checkout is
on the default branch, and says why when not. A commit the person makes in the
checkout meanwhile wins: level puts back what it wrote, except the files that
commit touched, and the note gives the one command that finishes the catch-up.

Landed (`personal/landed.sh`) passes Land's {outcome, sha, note} on to Deploy
once origin's default branch is still the landed commit; its id is `landed`,
so a stop past it tells the session its change is on main. A newer commit on
top stops at Main moved, and origin it cannot read at Main unchecked: neither
deploys an older commit over a newer one.

Deploy is an agent session in the run's worktree at the landed commit. It reads
the same docs in the same order for the documented deploy (a push counts only
when a doc says the push is the deploy), runs that and no other route, and
confirms the landed commit is what runs (a version or health endpoint, the
server's `git rev-parse HEAD`, the reloaded app). It pins `{outcome:
live|unverified|skipped|failed, note, sha, seen_live, commands,
left_for_you}`. The run ends Live only on `live` with the landed sha and what
showed it running (`seen_live`); a deploy that ran but was not seen running
ends Deployed, unverified; nothing documented ends Landed. The run's end
records the deploy on the Deploys page (deploys.md DP11): Live and Deployed,
unverified a live one, Deploy failed a failed one, Landed none. A step only a
person's hands can do (reload an extension, press a button in an app) is done
with `cast computer` when its grants are in place; otherwise Deploy names it in
`left_for_you` and finishes the rest, and Left for you posts "One step left for
you: …" on the task and the node. The run never waits for it. A documented
deploy that fails goes to the session (Fix deploy), which fixes the script and
the doc that describes it, or what broke outside the repository. After the fix
(`personal/after_fix.sh`) then reads git alone: a change that holds nothing the
landed commit lacks, with origin still at that commit, sends the same landing
back to Deploy; a fix in the change opens a new round; a fix the session
committed in the person's checkout stops at Fix not shipped, and origin moved
past the landing stops at Main moved.

Only the run lands the change: the briefs tell the session never to push the
default branch itself. A session whose turn leaves nothing of the change above
origin (it dropped the change, or landed it itself) stops the run at Left the
run (a deploy fix of its own edits that it pushed itself stops at Main moved,
from After the fix), which says from Land's markers what this run did: landed an earlier
commit and deployed nothing after it, set out to push one and never heard back
(so that push may be what landed it), or landed and deployed nothing. The run
never deploys what it did not land. A brief after which the change cannot be
frozen again stops at Fix not shipped when the session committed its fix in
the person's checkout, else at Fix not frozen. Each way back to the session
(Fix findings, Resolve conflict, Fix deploy) has `max_visits=3`. A run with no
session behind it stops where it would brief one: Conflict, Found work, Deploy
failed.

### Owed: a stopped change is taken up again

A change run that fails leaves its change owed (`owedChanges.ts`, the rule in
`lib/owedRules.ts`) until the change is on main, its task closes, a newer
change run exists, or a person stops it. A cron looks at each owed run and
does one thing:

| What stopped it | What happens |
|---|---|
| The task has an open blocker | It waits and names the blocker |
| `cast workflow cancel --then requeue` | It restarts once, on the machine that holds its work, and waits for that machine as long as it takes |
| Its machine died, or a shared incident holds it | It is left to `machineDeaths.ts` or `flowStops.ts`, until no try of theirs is coming |
| Anything else | Its session hears of the stop once, from the runner or a minute later from `runStopTell.ts`, and has two hours from 15 minutes after the stop; if it does nothing by then, or is gone, one new session takes over; when that one is gone or did nothing either, the person who asked is told it is theirs to decide |

After four hours the person who asked is told once, unless a blocker holds it.
A session counts as doing something while it is in a turn, parked on checked
background work, or active in the last 15 minutes; one that pinned `dormant`
has two hours. An open but idle session does not hold the change. Only a session
the run's owner may message, and whose account may read the run, hears of it.
A new session starts only when the run's account may still read the task and work on it;
otherwise a person who can read the task is told it is theirs.
`--then replaced` and a person's own cancel owe nothing. The record of how long
a change is owed and what was tried goes on over resumes and newer runs, and
ends when the change lands, its task closes or its newest run is given up: what is
sent on the task after that starts a new one. When a task has two change runs at
once, a live one carries the change: the other's stop asks nobody, and the one
that stops last is the one owed. From main a change
goes out by itself, and `deployBehind.ts` reports a target that stays behind.

### Machine slots: heavy stations take turns on one machine

A Ship runs on the asking machine's daemon, so every Ship started there runs
its Local CI on that one machine. A command station marked
`machine_slot="<name>"` takes a place in that named slot of the machine before
its script runs (`machineSlot.ts`; the names and their caps are
`machineCaps.ts` MACHINE_SLOTS: `local_ci`, 2, and `worktree` and
`change_checks`, one per 16 GB of memory and at least one, unless `cast config <name>.per_machine` or
`CAST_LOCAL_CI_MAX` / `CAST_WORKTREE_MAX` says otherwise; any other name, or
the attribute on a station that is neither a command nor a fan-out, fails
validation). Each
place is a lock held by a live pid under `~/.codecast/slots/<name>/`, so a
holder that died frees it on the next try. While the machine is short of
memory (`watcherMemory.ts underPressure`: the kernel's pressure level, or swap
filling while little is available) a slot admits one holder, never none, so
pressure that outlasts every holder cannot starve them all; it never counts
processes. The station waits up to its `timeout`, and the script's clock
starts only once it holds a place; a run cancelled while it waits never
starts the station. A wait that runs out is the outcome `no_slot`
(`workflow/stationSlot.ts`), and it goes to the station the node names in
`no_slot="<station>"`, never down the node's edges; without that attribute
the run stops there. It is an attribute rather than an edge because a station
placed with `before=` or `after=` writes no edges (its anchor's routes are
its own), and a cast that predates machine slots ignores both attributes and
runs the station as before. A station that is a branch of a fan-out needs no
`no_slot=`: its wait running out fails that branch alone, and the join's
edges decide whether the round goes on without it.
The place is released when the station ends or the runner exits; the runner
takes it without the lock's own signal handlers, so a Ctrl-C still records
the run stopped before the runner exits.

`cast slot run --name <n> [--wait <dur>] -- <cmd...>` takes the same places
for any command (exit 75 when the wait runs out). A signal goes on to the
command, and the place is given back only once the command has ended (killed
after 10s), so no second holder starts beside one still winding down. Work
that checks a worktree of its own (`/implement`, orchestrate's hands) runs as
`cast slot run --name worktree -- <cmd>`. `cast slot ls` and `cast queue`
list each slot's holders and waiters.

`change_checks` is the slot of a change run's check round, and a run waits for
it as long as it takes, never `no_slot`. A flow that checks in one command
station, after its review and not beside it, puts `machine_slot="change_checks"`
on that station, whose clock starts once it holds the place. The shipped `check`
segment does, so a repository that checks on the machine itself has the limit;
one whose checks run on a CI pool, as codecast's own do, takes no place. A fan-out takes one
place for its whole round: the attribute on it holds the place from before its first branch starts until only session
branches are left (`roundPlace.ts`): a review parked on a usage limit may wait
for hours, and it goes on without a place. A round resumed with only its
session left takes none. The wait has no limit, spends no
station's time and never ends `no_slot`, so a round is never run short. The
run holds nothing while its session fixes findings, while it lands, or at a
person's answer. Waiters start in the order they came, with two exceptions:
a round after the run's first, or one a dead runner left, goes ahead of first
rounds, and a run put first goes ahead of all. Only a person signed in to
codecast puts one first (`runPlacement.putFirst`): a CLI token is refused, since
any session or bot may hold it. It writes `round_first` on the run, whose runner reads it on its next look (30 s) and
moves up its own ticket. The round's step on the run page says the machine,
the place in line and who put the run first.

The number is the machine's own (`cast config change_checks.per_machine <n>`),
read again while runs wait, and its daemon reports it
(`devices.settings.change_checks_per_machine`). With 0 the server refuses a run
of such a flow as it starts there (`runPlacement.roundRefusal`), placed by
`--device` or not, and names the machines that take one,
leaving out those kept for their records. The machine asked is the one the run
goes to: a line's pool counts such a machine as one with no room for this flow
(`linePlacement.slotsFor`), for the sweep and a start by hand alike, and a run
bound for the pool starts whatever the asking machine takes. A run already going
when the number drops to 0 waits and says so.

A holder's lock carries when its process started (`processStart.ts`), so a
place is free on the next try after its runner ends, SIGKILL included, also
when the OS has given that pid to another process.

## FL5. A Claude Code workflow becomes a flow

A session that ran a dynamic workflow (the Workflow tool's `agent`,
`parallel`, `pipeline` and `phase` script) can add its shape to the pool:

```
cast flow import <script.js | wf_id> --as segment|line [--slug <name>]
```

1. **Trace.** The script runs in a sandbox with recording stand-ins for
   `agent`, `parallel`, `pipeline`, `phase` and the rest: no model, no
   network, no file access. Each stand-in records the call (its label, phase,
   prompt, schema, and which calls ran side by side) and returns a placeholder
   shaped like its schema, so loops and branches play out.
2. **Shape.** Code turns the trace into a graph: one station per agent call,
   calls made side by side become a fan-out and fan-in, a label that repeats
   across rounds becomes a loop back with `max_visits`, and the script's
   phases become the stages the map draws.
3. **Prompts.** Each station's prompt is written to its own file under
   `.codecast/flows/<slug>/`. A workflow's prompts usually carry the task they
   were written for; the session that wrote the workflow knows which words
   were the task, and rewrites them into `$task_title`, `$task_description`,
   `$branch` and the like. The command prints each prompt file for it.
   A script that reads `args` gets the args its run was launched with, read
   from the Workflow call in its session's transcript (`--args` overrides). A
   label carrying a round number ("critique:r2") marks a loop even when the
   placeholder answers ended the script after one round; the loop routes on
   the last step's `again` field, three rounds at most.
4. **A draft until it is general.** The import is written with
   `draft="<session>"`: only that session is offered it, and `cast flow
   publish` refuses it. The session makes it general (each station and the
   flow named for what it does in any change, a description and prompts that
   name no one task) and deletes `draft=`.
5. **Check and publish.** `cast flow validate` reads the graph and names what
   is missing; `cast flow publish` pushes it to the team's pool.

The Workflow card in the transcript offers "add to flows" once the run has
finished, which asks the session that ran it to do the import and make it
general, since it holds the context to.

## FL6. What people see

One drawing serves every surface (`FlowDiagram` over `lib/line/flowDiagram.ts`):
the path a change takes when every step passes, left to right; a segment of
several steps as a frame holding them; a fan-out as a frame of steps stacked
side by side; each step marked with who does it (an agent, a command, a
person). A definition shows the routes off the path as neutral words under the
step they leave, one form each: an end by its own name, a route to a station as
"outcome → station". A run shows each step done, current or stopped, and only
the route it took, red only where it stopped. A step whose result (its pinned
JSON or its script's, `lib/ship/stationResult.ts`) says `outcome: skipped` ran
and found nothing to do: it is drawn Skipped, apart from done and stopped, its
note on hover. A step a station left to the person reads "One step left for
you: …" on its stage. A run that landed and ended short of Live says the end it
reached (Deployed, unverified; Landed) where Live would be.

- **In a conversation**, a flow is one object (FL8): a `cast flow run` card
  follows the run live (state in words, the task, Stop while it runs, the
  library it builds on, Save) and stays visible, never folded into a "ran N
  commands" receipt; so does a flow the session wrote and read back
  (`validate -`, `show -`, a dry run). A ` ```flow ` fence draws
  `{"flow":"<slug>"}` or `{"run":"<id>"}` in any reply. The Workflow tool card
  carries "add to flows".
- **The team's default flow** (`teams.default_flow`) is the flow a session's
  change is offered first. A team admin sets it with Make default on a flow's
  page in /flows, where the library marks it Default; any flow that takes a
  branch qualifies. A team that set none, or set one that left the pool, gets
  `change`, labeled Ship (`defaultFlowOf` in `shared/contracts/flowPool.ts`). A
  personal workspace (FL2) gets `personal`, also labelled Ship, and `change`
  names it there unless the repository has a `change` flow of its own
  (`workspacePool`, `shipFlowSlug`). The CLI reads it
  from `default_flow` on `/cli/workflows/pool` and resolves it by the same
  function against its own pool (FL2's, the repo's flows included): a nameless
  `cast flow run` runs it, `cast flow ls` marks it, and session start names it.
  The default is the team's only when that team was named or the directory is
  mapped to it; an unmapped directory takes none and gets `change`, as session
  start, which reads no team there, names it, unless it is established as
  personal, which gets `personal`.
- **On a session's header**, Ship lists the lines that take a branch from the
  session's own pool: the library's, the session repository's, and those filed
  under the session's workspace (its team, else the viewer's personal one), the
  workspace's default first and picked; a personal session's lists `personal`
  in `change`'s place (`shipPicks`). Each row is the flow's label (a
  repository's flow that replaces a library one adds the repository's name,
  "Change · union-mobile"), whether a person approves before it lands, read
  from the graph ("Asks you every time"; "Asks you if it edits CI" when a person is
  asked only on a side route and that person's step says what makes a run ask
  with `asks_if="it edits CI"`, words that finish "Asks you if …", set on the gate
  or on a segment node that holds it, the nearest one first, as change's `decide`
  and Union's Land `card` do; "Sometimes asks
  you" when it says nothing, never the route's label, which names the route; "No
  approval"), and its stages; a lone flow has no row, and its label and approval
  sit beside Ship. The confirm after it says the same: a question every
  run, "Only if it edits CI" (else "On some runs"), or none. The stages are the
  journey's: the stations a passing run takes, never one only a failure
  reaches (a later deploy after a failed one), and a station marked
  `fold=true` is bookkeeping, drawn as part of the stage before it (change's
  Verdicts reads in CI + Review, its Merged in Merge); it runs like any other
  station. A stage reads Person only when a person is asked on its passing
  route, never for a card a segment reaches on a side route. A segment stage
  with more than one step, or a route off them, shows its inside, read from the
  graph (`insideOf` in `lib/ship/segmentInside.ts`): under its name a quiet line of
  its passing steps ("PR · CI + Review · Merge"), and a press on it opens them
  in place down a spine that ends at the segment's end ("Merged"). Each route
  off a step hangs under that step, labelled by its edge's label, through the
  steps it runs to where it goes: back to a step ("↩ Merge"), back to the
  session (an end the composing flow sends to a `backend=subject` station), or
  a stop. A route walks on by its edges' conditions alone, the passing one
  first, then a step's default; an edge whose condition compares two words the
  parser wrote in (a segment param) is never taken. A route through a person's
  step is dashed and carries its "Asks you if …" words. On a run each step and
  route takes its state (the route that sent the work back, the card that
  waits). A single stage that sends work back draws a hook under itself. It draws the picked one and
  opens the shared confirm review: steps, agent sessions that start, questions
  for you, who does each step, the ways it can end, how to stop. Confirming
  asks the session to run its own change through it. On a phone it opens as a
  sheet from the bottom. The pool's feed is read only while the list is open.
- **On /flows**, the landing view (G then W) lists the owned flows, one row
  each: owner, on switch, the projects it takes from, who decides, its steps,
  and what it holds now. The decisions count opens Decisions narrowed to that
  flow (`?view=foryou&flow=<handle>`), the queued count its problems. Under
  them, the pool run by hand and the segments, each opening its detail: drawn,
  what it takes, what it is made of, what it is part of, and the changes that
  ran through it, each opening its live run card.
- **On /flows/<handle>**, one flow's page: its overview (counts, owner,
  switch, projects, decider, merge, steps drawn) and the same Decisions,
  Timeline, Problems, Steps and Deploys views over its projects, one picked at
  a time. `/line` addresses from before redirect to their place under /flows.

## FL7. What agents see

`cast flow ls` prints the pool, one flow a line: its slug, kind, what it takes,
and its passing path (`Check → Review → Decide → Ship`, side routes counted).
`cast flow show <slug>` prints each step, who does it, and where it sends the
work, a fan-out's branches under it. The Workflows section of the agent
instructions (`shared/contracts/snippetsWorkflow.ts`, also `cast guide
workflows`) carries the commands and the segment syntax. Session start adds
one `<flows>` line naming the flows a session's own edits can run through,
the default first: this checkout's and its mapped team's (`flowsLine` in `stableContext.ts`,
about 320 bytes inside the 9000-byte budget the feed gives way to). Reading
the team pool there also refreshes this machine's copies of the team's flows.

## FL8. Flows a session writes, and backbones with slots

An agent puts its work in a flow one of three ways, and the agent instructions
(FL7, `cast flow --help`) say when each fits: a library flow that fits runs as
it stands; a library flow that fits as a backbone is extended, with the parts
this change needs done its own way written as generated segments; a flow is
written whole only when nothing in the library has the work's shape.

**Slots.** A backbone marks a node `slot="<what it must do>"`, optionally with
`flow=` for the steps it runs when nothing fills it (say a Check slot with the
`check` segment as default). No shipped flow leaves a slot; a team's backbone can. A flow that names the backbone
by `extends="<slug>"` fills the slot with `subgraph <slot> { ... }`. The parser
(`parser.ts`) reads a fill as an inline segment and expands it exactly as
`flow=` expands a library segment (FL3): its steps take the slot's id as
prefix, its first step is entered from the slot, and its last leaves by the
slot's own edges. A fill written as a chain gets its start and exit made for
it. A subgraph may fill only a slot of the base or a node of its own file, so
a backbone's other stations stay the team's; an empty slot makes a flow a
backbone that `cast flow run` and the runner refuse, naming the slots to fill.
`extends` resolves a file beside the graph first, then a flow by name through
the same resolver as `flow=` (a library run passes its own, pinned to the base
version it recorded).

**Flows written in a session.** `cast flow run -`, `validate -` and `show -`
read the graph from stdin (`workflow/sessionFlow.ts`). The file is kept at
`.codecast/session-flows/<slug>/<slug>.cast` inside the work tree (so a run's
push records where it lives, and the library collects it as a session flow),
hidden through the checkout's `info/exclude`, and marked `draft="<session>"` so
the library offers it to nobody until saved. Each library flow it names by slug
is pinned beside it by a one-line stub extending the file the pool read, so the
runner, a separate process, parses the graph that was validated. A name the
library holds is refused. `validate -`, `show -` and a dry run push it as the
session's own draft graph and print where it is kept, so the transcript can draw
it before it runs.

**The object in a transcript** (`hooks/useFlowObject.ts`, shared by web
`FlowFence` and the phone's `FlowCard`). A run draws the graph it ran (its
workflows row through `graphOfRun`, readable by anyone who can read the run),
the library's own copy when it is the same flow, else the team's session-flow
row. A segment written in place reads as a filled slot ("written here"), read
from the source (`flowFills`) or the session-flow row's `fills`; a pushed row's
segment exits are found structurally, since stored nodes carry no segment
fields. Save is the session-flow row for the run's graph (matched by
`graph_hash` and workspace) through the store's `saveSessionFlow`; a saved one
links to its library slug and version, and a graph the library already holds
as it stands has no row and shows no Save.

## FL9. The blind judge

Every change gets the same risk check whoever made it: a person's session, an
agent or the line. The `judge` segment (`templates/judge.cast`) asks one model
how likely the change is to need a follow-up fix, as a percentage, and it
cannot know the author, because nothing that names one reaches it.

- **What it reads.** Two scripts build its input (`cast flow blind diff|guidelines`,
  `workflow/blindChange.ts`). The diff runs from the merge base of
  `$default_branch` and `$branch` to the branch, with every file named and its
  line counts; lockfiles, binaries and snapshots keep only their counts, and
  files too long for the station's record keep both ends. The `index` header
  lines go, and so do the range's author and committer names (each part of a
  name too), every email, the ids the flow names (`--redact $branch $worktree
  $change_session $change_conversation`) and signature lines (`Co-Authored-By`,
  `Codecast-Session`, `Signed-off-by` and the like). Commit messages and the
  branch name are never read. The guidelines are each CLAUDE.md or AGENTS.md
  at the root or above a changed file, as they stood at the base, each text
  once (a symlinked CLAUDE.md is read as its target).
- **Who judges.** A call station (`shape=note`, learning-loop.md LL1): one
  prompt (`templates/judge/risk.md`), no tools, no session, charged to the
  team's model budget. It cannot look anything up, so what the scripts hand it
  is all it knows.
- **What it records.** The call station's node record on the run
  (`<node>__judge`, segment_flow `judge`) holds its answer as
  `{"risk": 0-100, "why": "..."}`, and the exit the run passed says which way
  it went: `low`, `high` (risk at or above `above`, default 50), or `unscored`
  (a script or the call failed, or the answer held no risk). A change the judge
  passed (`low`) that a later fix traces to (`cast line fixloop`) is one of its
  misses; that rate is how the team learns whether to trust it.
- **Where it runs.** In the library only: no shipped flow uses it yet. A flow
  adds it after Review and records it (`review -> judge -> decide`), or gates
  on it by routing its exits (`judge -> ship [condition="judge.exit = low"]`,
  `judge -> decide [condition="judge.exit != low"]`, the bar set with
  `above=`). It earns a place in a flow when it tells that repository's
  changes apart better than their size does. Dry runs, each on 80 past changes
  (40 that a behavior fix traced to within 7 days, 40 size-matched that no fix
  touched; CI housekeeping fixes left out), AUC with its 95% interval:

  | Repository, input, model | Judge | Size alone |
  |---|---|---|
  | union-mobile, diff, sonnet-5-5 | 0.72 (0.62 to 0.83) | 0.50 |
  | codecast, diff, sonnet-5-5 | 0.56 (0.43 to 0.69) | 0.55 |
  | codecast, each changed file whole, sonnet-5-5 | 0.53 (0.40 to 0.65) | 0.55 |
  | codecast, diff, opus-5-5 | 0.51 (0.38 to 0.65) | 0.55 |

  So it carries signal on Union's changes and none yet on codecast's. On Union
  a bar of 60 flagged 15 of the 40 changes that later needed a fix and 4 of the
  40 that did not; a bar of 70 flagged 7 and 0.

## FL10. The climb

The climb (`templates/climb.cast`; design "Goals that agents can climb" §4)
hill-climbs one goal metric through the goal's environments (envs.ts, `cast
goal envs`): many cheap candidates on the dev split of the low levels, the
few that separate from base on the held split, one promoted to a production
experiment that a person approves. It is a whole flow that takes a task: the
task's `goal_ref` names the goal, and optionally the metric (`cast task create
"Climb in-9" --goal-ref in-9:dollars_per_intro`, then `cast flow run climb
--task ct-N`).

Agents write two things. Frame writes the climb card (`$run_dir/climb/card.json`:
target, levels with the plausible effect of one change on each, budget,
candidate count, hypothesis space); Propose writes the candidates, one change
each on its own branch from the base, with a hypothesis and a predicted delta
(`candidates.json`). Everything after is `cast climb <station>`
(`climbCommand.ts`, `climb/engine.ts`) under the rules in
`shared/contracts/climb.ts`, which no station can bend:

| Station | What it enforces |
|---|---|
| Gauge | The base is the default branch's upstream tip, fetched when Gauge starts, never the checkout's own HEAD: a shared checkout lags its default branch, and a base without main's latest env fixes fails the same way every run. A climb that builds on a pending change (a task promoted but not yet in main) names it on the card as `stack`, a branch or commit or a patch, with its task. The base is then that change applied onto the tip, as a commit no branch points at (a conflict sends the card back), so candidates are built on it and every effect is measured beyond it, and Promote files only the increment, blocked by the stack's task. The card records the base, the ref it came from, and how far the checkout's HEAD stood from it; a failed fetch or a checkout with no upstream is said there. The card held to the caps: it must climb the task's own goal, budget the smaller of the card's and the ceiling (the goal's own, else the product repo's climb.toml (in its .codecast directory) as committed at the base, `[goals."in-9".budget]` or `[budget]` with `usd` and `runs`, else $25 and 60 runs), at most 8 candidates, only the goal's own L0..L3 envs. Before anything runs, a preflight checks every chosen level and every goal L0 check in seconds, from git at the base and the goal's standings. Each must be declared at the base at its level, with a dev split and `protects` named, and a scoring level Confirm will run needs a held set in codecast. The card goes back to Frame with the whole list of what fails. A dev set in codecast is optional: an env with none runs on its own cases, as before sets existed. A scoring level must be a score: an env declared `role = "check"` (a sensitivity check such as the share of picks a fit read passes) is never climbed, because climbing it alone trades the score for it. Pins the base, the goal's checks (its L0 envs and its `role = "check"` envs), and the installed packages the grading files import. The files that grade are every env's `protects`, the files each env command names with the directory each sits in, and `.codecast/**`, `.gitattributes`, `.gitmodules` and `node_modules`. They are derived from git at the base at every station, never read from the climb's state. A level whose env declares no `protects` is refused: a runner imports the product it scores, so only the env's author can say what grades. Before anything is spent, it reads the card's `production_lift` (the plausible relative lift of one change on the goal metric) against that metric's own reading (`metricReadings`, its 4-week MDE). When no 50/50 test within half a year can confirm one change of that size, the card says so: the evidence for a winner is then its held-split result plus the goal's prediction record read back over many climbs. Three base runs per scoring level (reused only when filed at the same base sha before the climb's task existed) give its minimum detectable change, counting both the per-case spread and a shift of the whole run, and never below a floor that sets it when the base runs agree exactly, as a cached grader makes them. A level is compared paired, case by case, so its floor is the change a moved case makes times the square root of the share of cases a change moves over their number: the share from the card (`moved_share`), else from this level's earlier climbs in the registry, and the moved change from those climbs, else the cases' own spread. The unpaired standard error of the mean stands in only when neither says what share a change moves, and an env may declare its own floor (`mde`); a level whose MDE is above the card's plausible effect, or above 0.1 whatever the card says, is refused. A refused card goes back to Frame once (exit 5); no level that can see one change stops the climb (exit 3). |
| Admit | Each candidate starts at the base, is a commit no other candidate is, changes something, and touches no protected path (renames read as the deletion they are). |
| Review | An independent reviewer refuses candidates that game the score in ways a path check cannot see (`cast climb refuse`). |
| Screen | Dev split, cheapest level first, with the base's own declaration. Before each run the candidate's tree must hold the protected files as the base does (checkout filters included), and a run whose `env_version` differs from the base's is refused. A candidate goes on when its paired delta's lower bound clears 0 and the delta clears the level's A/A band; the better half go on when a dearer dev level follows. Each candidate's effect is reported beside the card's plausible effect, with how many cases its change moved past the base's own run-to-run spread. |
| Confirm | Survivors on the held split of levels whose env declares `protects`, run only through `cast env run --split held`, whose result carries scores on hashed ids; a held failure is recorded as a fixed phrase, never the runner's words. The base runs there twice, before and after the candidates, and each candidate is read against their mean with the wider of dev's and the held A/A spread, so drift over the sitting (live or inline regrades) is not read as gain. A candidate whose held change moves far more of its cases than its dev change did is reading the held runs' drift and is not confirmed. A dev gain that does not hold there is logged as overfit against the candidate. A climb with no held split confirms nothing and stops. |
| Guard | Best held delta first: the checks gauge pinned plus any the goal names now (an L0 check: no case worse; a `role = "check"` env: its mean over the cases both sides scored may move against its `direction` by at most its `tolerance`), and the eval command of the line profile committed at the base, with `cast line eval-result`. The command is read the way it runs: each path under the `cd`s it makes, from the directories of the scripts it already reached (a wrapper that changes directory and runs the command after its `--`), or as the one file at the base whose path ends with it (a `$project_path` filled in for another directory), and the gate runs on the tree's copies of those files. A candidate is refused when it changes a file that command starts: a script and its directory, followed through package scripts (`bun run eval` pins package.json and the script `eval` runs). Every candidate is refused when the command names a script none of that reaches, and the refusal names it. An L0 check whose env declares no `protects` fails the guard. Each eval run counts against the budget, and runs under a limit: `[guard] timeout_s` in the product repo's climb.toml (in its .codecast directory) at the base, else twice the longest gate this climb has run, else two hours. A gate past its limit is stopped with its whole process group and reads as void (Hold checks it again; it never passes), naming the command and its last output; an env check past its `timeout_s` is void the same way. A check is judged on the cases the base scored: a case the base never scored has nothing to be worse than, so cases only the candidate scored never hold it (a climb that fills empty lists scores more of them). A void verdict (an outage, a capped pool, a case the base scored left unscored on the candidate, a gate that could not score) is pending, never a pass; a case the base scored that the candidate dropped with nothing unscored fails: a real failure among the cases both sides scored still fails, and otherwise promotion waits on the best survivor's verdict, with no lesser survivor promoted past it. The first to pass is promoted; each refusal is logged. |
| Hold | Guard's void verdict parks the run here (no slot, no session): the void checks re-run every 3 hours for up to 3 days (`cast climb guard --hold`), each run counted against the limit, until a real verdict lands. Then the run goes on as Guard would have, or stops at Record when the hold runs out. |
| Mode | How the repo ships a promoted change, from the product repo's climb.toml (in its .codecast directory) at the base, `[promote] mode`. `line` is for a product that ships approved work live and runs a split test only when a person asks: Promote files the winner as a subtask for the product's own change line, with `--predict` and the evidence, and Filed puts the computed record on it. The line then builds, reviews and ships it, and its decision is the person's. `experiment`, the default, goes to the decision below. |
| Promote, Evidence, Decide | Promote files the change as a subtask of the climb's task under the climb's goal, with `--predict` (read back after ship, predictedEffect.ts). It records the subtask with `cast climb promote`, which replays the stations first, and writes the question proposing a holdout experiment sized by `cast climb experiment`: the weeks a 50/50 test needs for the predicted lift, from the metric's own reading (`metricReadings` over the goal's live series, the one `cast goal show` prints), so its level, pooling, cohort periods and observed spread are the goal page's. Decide asks that question with the climb's computed record as its document and Promote's case after it. Start opens the recorded task; Drop closes it. Nothing reaches production without the answer. |
| Record | Every end passes here: the summary (tried, refused, separated, overfit, guard refusals, undecided, cost against budget, outcome) goes on the goal as an update and on the task. When the climb screened anything, the record carries a Hypothesis line: the best survivor's effect against the card's plausible effect, read as held (half or more), weaker than expected (down to a sixth) or refuted (under that, or nothing separated). The next Frame starts from it. |

Every env run is checked against the budget before it starts and counted
after; a run the budget cannot cover stops the climb (exit 4) with the
undecided candidates named. Spend counts every run the climb started,
failed ones included at their declared cost, and a run that failed is never
run again.

No decision rests on a file an agent could write. Agents and candidate code
run as the same user as the climb, so the climb's state (under the CLI's
directory, sealed against casual edits, `climb/store.ts`) is only a cache of
which filed attempt answers which run. Every station reads those attempts
back from the registry and checks that each is the run it claims: env,
split, candidate label and sha, version, filed under the climb's task after
it began, or reused from before it. Each station then replays the stations
before it from those attempts, so a forged status, cut or budget changes
nothing, and an attempt that is not the run it claims stops the climb. The
installed packages the grading files import (found as Node resolves them,
from the importing file up) are fingerprinted at gauge by what can change a
grade: each one's name and version and its lockfile integrity entry, never
the files other sessions touch in a shared checkout. When that changes during
the climb (a reinstall, an upgrade), the base is measured again on the new
state, the old runs keep their cost on the ledger, and no comparison mixes
the two. A station that fails says what the climb has filed so
far, or that it filed nothing, and a run the registry refuses to file is
counted with the registry's reason. A failed run is reused only within the
attempt (the flow run) that made it, so its stations replaying one another
pay once; the next run of the flow runs it again, since the env may have been
fixed since, and the old failure keeps its cost on the ledger. A climb that
stopped, or never kept a level, starts fresh when the upstream base has moved,
and its old state is kept beside the new one. `cast climb where --dir
<run_dir>/climb` prints where a climb's state lives, and `cast climb reset`
sets it aside so the next run starts fresh. What stays on trust is the registry
itself: it records an attempt's candidate, sha and task as the filer states
them, and agents file as the same user, so an agent that reads the seal's
key can file a result it made up and point the cache at it. Closing that
needs filings signed by a credential agents cannot read: a separate OS user
for the climb's stations, or a run credential the server checks. Also on
trust: the eval gate's verdict per candidate and the spend the cache
records. Runners start without the run's values in their environment.
The held split's own protections are the registry's (envCases). Runs already
filed are reused, so a resumed run pays for nothing twice.

## FL11. The intent check

`intent` (`templates/intent.cast`) is a segment in the pool that answers one
question: did the person who started the run already say, in their own words,
that this change should ship? A flow composes it where a card would otherwise
ask that person (Union's land runs it before a mechanism or gate-edit card)
and routes on its exit, `cleared` when the starter's word covers the change
and `ask` otherwise. It writes nothing to the run.

Asker (`cast flow asker [$change_conversation] --task --run`, the chain walk
and provenance of `originator.ts`) reads three things. The first is the words
people typed into the sessions the change came through, in the order they
said them. The second is their answers to the decision cards those sessions
and the task asked. A person's answer on a card counts like a line they
typed; an agent's or a policy's does not. The third is the run's starter.

Which sessions it reads depends on how the run started:

- A run that names a session (`$change_conversation`) reads that session's
  chain and the chain of the session that filed the task. A run from a plain
  shell names the task's live bound or handoff session.
- A run that names none, because every such session is killed or
  unreadable, reads what Verify walks. A run a session started reads its
  spawner's chain and the filing session's.
- A run no session started reads the task alone. `createFromCli` gives a run
  that names no spawner the project lead's standing session and marks it
  `spawner_stand_in`. No chain climbs to a stand-in, not even from the run's
  own hands, whose spawner link names it.

The task's sessions are the one that filed it, then those its change came
through (`lib/taskOwner`): the sessions bound to it (`active_task_id`, set by
a start or a move to in progress) and those that handed it off (a `Handoff:`
review comment). Up to twelve of the newest count, never one reviewing the
task, and each is walked up its own chain. A session that only linked itself
to the task (a `cast task update` that does not move it to in progress) is
none of them. A task no session the reader can read is tied to fails the
read.

Only a message's typed part counts
(`typedPart`): what a composer send handed over as typed
(`pending_messages.typed_text`, never the quotes, mention context or
attachments folded around it; a joint send hands over none, and merging two
queued rows clears the mark), or a terminal line with its `<pasted_content>`
blocks and mention context taken out, a slash command as `/name args`. A
short paste the terminal took as typing, or text pasted into the composer
box, cannot be told from typing and counts. A terminal line counts only in a
session the daemon marked `--interactive` (Claude Code's `cli` entrypoint,
Codex's terminal UI or VS Code extension), read from the transcript head at
create and, for a session recorded before the mark, on its next sync
(`conversations.markInteractive`, which only adds that mark to the caller's
own unmarked session); the Agent SDK, `-p`, any other agent and an unmarked
session read as program, as do a brief, a relay, an agent's "approved", an
echo whose words a queue row of the session holds (read only from the day
around the line), and a session another one handed its work to.

Change records the commit it diffs (`$run_dir/intent-head`) and reads the diff
as the judge does. Read, a model call (`intent/asker.md`, held by the
`intent-read` evals), answers `{ship, session, line, card, quote, in_scope,
why}`: an explicit ship word, an accepted plan that ships, a /drive request or
a card answer choosing to ship, from the starter, not taken back later, and a
change inside what they asked for. Verify then sends `cast flow intent-verify
--cite <session>:<line>` (or `--card sd-N`) `--quote --head --record`, and the
server is the gate (`/cli/intent/verify`, `verifyCitation` and
`verifyCardCitation`): the caller is the run's own runner; the cited line or
card was said on a chain the server walks itself, as the run's starter may
read them, never from a session the caller names: from the session that
started the run and the one that filed its task, or, for a run no session
started, from the task's filing, bound and handoff sessions (any other task
comment names no anchor) or, for a card, on the run's task; a line is typed,
a card was answered by a person; that person is `run.user_id` and no agent
account; the line's typed part or the card's answer holds the quote with
whitespace folded; and no person answered other than Ship on the task's Ship
cards after it was said (a composer line is dated by its submit, a card by
its answer). The check guards against honest misreads, not a token holder
forging a session's links. Verified, the server comments on the task `<name>
said to ship: "<quote>" (<cite>), checked against the record.` and the station
writes `$run_dir/intent.json` (`{starter_id, starter_name, cite, quote,
head}`, the cite `<session>:<line>` or `card:sd-N`, the starter the server
checked and the commit Change diffed) for the composing flow to read. Every
other ending is `ask`, after one task comment saying why (`Intent asks a
person: ...`: the model's why, the server's refusal, or the failure): no
session or task behind the change, a task no session is tied to, a branch
that does not resolve, a failed script
or call, an answer that is not JSON, ship false, out of scope, or a refused
citation. Asker removes any earlier intent.json first, so a leftover file
never reads as a verified word.

## FL12. Subagents

A station's session can hand work to helpers of its own: subagents, declared
in the flow as nodes that name the station (`subagent_of=<station>`). A
subagent is never a step. No edge reaches or leaves it, the runner never runs
it, `foldFlow` counts no station for it, and a diagram hangs it under its
station (`cast flow show` prints it there, and the app opens its
instructions from that chip). Its `prompt` is its instructions ($vars expand
as a station's do), its `label` is what it is for, as the session reads it in
its tool list, and its id is the name the session calls it by. Being a node,
it versions, saves, diffs and edits like any station's prompt.

When the runner starts the station's session it hands the subagents to the
spawn (`/cli/spawn` `subagents`), and the daemon launches Claude with them
(`--agents`); another client drops them with a warning. Each subagent's
instructions are also written to `$run_dir/subagents/<name>.md`, and the
station's brief names that path, so a session resumed without its launch
flags, or on another client, gives the file to a general subagent.

A subagent named `presenter` on a station some gate names as its asker
(`asker=<station>`) writes that station's decision. It reads that it works for
the session that started it, then the base presenter (`presenter.md`), then
its own prompt as the line's addendum, and posts the decision with `cast
decide`, which posts it as the station session's own. The station's brief
carries a short handoff in place of the base presenter: start the presenter
with the work, read what it posted as the person will, fix it with `cast
decide edit`, and answer the person's replies. A station that presents with no
presenter subagent reads its own prompt and then the base presenter, as before.

Every unattended station reads the work first: the flow's goal as a heading,
then the station's prompt, then how to work (`unattendedGuidance`, shared
contracts), which ends with how the turn ends and when a decision goes to a
person.
