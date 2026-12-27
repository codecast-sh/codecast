# Shipping a shared checkout

Many agents edit one checkout at once, and everything they leave uncommitted
ships in one pass while they keep working. `cast ship checkout` is that pass;
`cast land level` and the daemon's level sweep keep the checkout on top of its
upstream between passes. The code is in `packages/cli/src/land/`.

## Why the usual tools do not work here

A shared checkout is never clean for more than a few seconds. `git pull
--rebase` refuses a dirty tree; `git stash` sweeps up other sessions' work and
races the watchers that rewrite generated files; `git reset` moves the diff
base under sessions that are mid-edit. Assembling commits in a separate
worktree avoids all three but leaves the shared checkout behind its upstream,
with its landed edits still showing as uncommitted.

So nothing here rewrites the shared tree except the level, and the level only
writes files nobody in the checkout has changed.

## The pass

| Stage | What happens | Where |
|---|---|---|
| Freeze | The whole working tree becomes one git tree through the turn snapshot's private index. What ships is this tree: an agent writing a second later ships next time. | `commitGroups.ts`, `treeSnapshot.ts` |
| Attribute | Each changed file goes to the session that wrote it last, read from the transcripts in the sync ledger (and workflow transcripts under their parent): Edit and Write calls, shell commands that write (sed -i, a python heredoc, a redirect, mv), Codex patches. Incremental: each transcript is read once, then only what it appended. | `attribute.ts` |
| Plan | One group per session, titled from the session, with its state, whether it is mid-turn and its last words. Files named or shaped like credentials are held, and so are stale copies: a file whose content is an older version of itself (it never caught up when HEAD moved), whose diff would revert the commits since. The plan is written to `.git/codecast/ship-plan.json` and pins the frozen tree. | `shipCheckout.ts` `makePlan` |
| Judge | An agent (the `/deploy` flow, or a person) reads the plan: holds a group that is half done, splits or merges groups, rewrites messages. Optional: without it the default plan ships. | |
| Commit | Each shipping group becomes a commit built from the frozen tree in a private index, with the session trailer when the session is team visible. | `buildCommits` |
| Replay | The checkout's own unlanded commits, then the new ones, are rebased onto upstream in the object store (`git merge-tree --write-tree --merge-base`). A commit upstream already holds is dropped. | `replay.ts` |
| Import gap | When groups are held, a shipped file that imports a held file stops the pass: the tree would typecheck and the commit would not. | `importGaps` |
| Level | The checkout moves to the result. Files equal to the result are only re-indexed; files nobody touched are rewritten; files edited since the freeze are merged three-way from their frozen content, so typing during a ship is kept, never overwritten. | `level.ts` |
| Check | `[ship] check` runs in the checkout, then the test files the pass changed. `CAST_SHIP_BASE` names the upstream commit the pass replayed onto, so `cast check --changed-since $CAST_SHIP_BASE` checks only the programs holding a changed file. Errors only in files the pass left out are ignored. With more projects than the machine's watcher cap (6 here, 7 projects), a pass touching all of them cold-starts one or two programs, about two minutes. | `runPlan` |
| Deploy, push | `before_push` deploy steps whose paths match, then the push. If upstream moved meanwhile, the commits replay onto it and the checkout levels again. Then `after_push` steps. The repository's lease on the server (`land/repoLease.ts`) is held from the first `before_push` step through the push, so a change flow's Merge station on any machine never deploys or merges in between (flows.md, Merge). | `runPlan` |

On the real checkout (768 files, 43 sessions) a plan takes under a second warm
and the pass about 6 seconds before the check and deploys.

`mode = "pr"` (the default) pushes a branch and opens a pull request instead
of pushing the default branch, and leaves the checkout's branch where it is.

## Stale copies

A checkout's HEAD can move while some of its files stay behind: it lagged
upstream and caught up without rewriting them, a per-file level skipped them,
a worktree's patch was applied on an older base. Against HEAD such a file
reads as an edit that removes what later commits added, and shipping it
replays those removals onto upstream as reverts (union-mobile, Nov 8: a
73-commit batch undid e7fb2f23cc across eleven files). `land/staleCopy.ts`
streams HEAD's recent history of the changed paths (`git log --raw -p -U0`,
3000 commits or 60 days) and holds a changed file in the `stale` group when:

- its frozen content is exactly an earlier version of that path;
- it is absent, no session removed it, and a commit in the window added it;
- it resembles an earlier version more than HEAD's, and most of the lines it
  removes were added after that version;
- a hunk of its frozen diff undoes a commit hunk whole: every line the commit
  added is gone (and did not move to another changed file), what it removed
  is back, and the frozen hunk adds no more than a genuine edit beside it
  accounts for. Big real edits around the stale part do not hide it.

The group's note names the commits each file would revert. Replayed on the
Nov 8 batch (its first commit's parent as HEAD, its last tree as the freeze)
it holds 24 of 926 files, every file that lost e7fb2f23cc among them.

What it does not hold: removing part of a commit hunk (a function deleted
from a file a recent commit created, which is how refactors read), rewriting
lines a commit added, a file's creation, and anything older than the window.
What it holds that may be meant: a session deliberately reverting a recent
commit's hunk or restoring an earlier version of a file. A held path ships
once a person moves it to another group.

## Configuration

`.codecast/workspace.toml`:

```toml
[ship]
mode = "direct"        # or "pr"
check = "cast check --changed-since $CAST_SHIP_BASE"   # the projects this ship touches; "" skips
tests = true           # run the test files the pass changed
level = true           # the daemon keeps the checkout level with upstream
flow = "change"        # run each pass through this flow, always by name

[[ship.deploy]]
name = "convex"
when = ["packages/convex/**"]
run = "packages/convex/deploy.sh --typecheck=disable"
stage = "before_push"
```

Without `flow`, a deploy step runs in the checkout, so it deploys what the
checkout holds, edits the pass left out included: a held group that touches
deployed paths still reaches the backend. With `flow`, the flow's Merge runs
the `before_push` steps from the change rebased onto upstream, before it
merges (flows.md FL4), and its Deploy sends the targets the change touches.

### Telling the role that guards a path

A repository names paths a role reviews after the fact, and every commit a
ship lands on them goes to that role as one message:

```toml
[[ship.notify]]
role = "prompting"                     # a role handle in the checkout's workspace
paths = ["prompts/", "lib/budget.json", "fixtures/**/*.json"]   # a directory (trailing slash), a file, a glob
command = "git ls-files -- '*.prompt'"   # optional: prints more paths, one per line, run at the repository root
```

After the sweep pushes (or opens its pull request), and after a flow's Land
lands, `land/guardNotify.ts` sends each role one `/cli/role/wake` per landed
commit that touches its paths. It runs once the ship has released the
repository's lease, so no other ship waits on it. The rules are the union of
the manifest before the change and after it, so a commit that removes or
narrows a rule still notifies for what it changes. A rule's `command` runs in
the landed tree, so a commit that edits the list it prints is read by its new
version; name the file the command reads in `paths` too, and a change to the
list always notifies. The message names the sha, the guarded files, the
subject and the sessions whose edits they were: a swept commit's group
session, a Land run's change session (or each file's writer for a checkout's
change), else the commit's `Codecast-Session` trailer. Only commits this push
added count: one a teammate pushed while the sweep retried is theirs. The role
is looked up in the workspace the checkout reads as at session start
(`directoryWorkspace`): its folder rule, by path or by repository, so a clone
on another machine finds the same team; the active team is never read. An
unreadable rule, a failing command or a role that is not there is a warning in
the log, and the commit stays landed. A cast that predates `notify` refuses to
ship a manifest that has it (`shipKeyRefusal`), so add the table once the
machines that ship the repository run a cast that reads it.

### A pass through a flow

With `flow` set, `cast ship checkout` neither pushes nor opens a pull request:
it runs `cast flow run <flow> --checkout` and prints what that started. `flow`
always names its flow; shipping never takes a workspace's default flow, so
`"default"` is refused. The flow freezes the checkout as its change, planned
as above, a commit per writer on a branch of its own cut onto freshly fetched
upstream, and its stages check, review, land and deploy it (flows.md FL4). A
finding goes to the sessions that wrote the files it names, each told only its
own files; the run waits for them, freezes the pass again and goes on.

What changes for whoever ships: the plan file is not read. `--dry-run` still
prints the plan, but the pass is frozen again when the flow starts, its
messages come from the writers' session titles, and every group that can ship
does. So the flags that steer a pass this command pushes itself (`--plan`,
`--only`, `--hold`, `--commits-only`, `--message`, `--no-check`, `--no-push`,
`--no-deploy`) and `--no-fetch` are refused rather than ignored. Work that is
half done stays out by its writer finishing it or setting it aside, not by a
hold.

One checkout runs one such pass at a time. The pass that holds it is written
to `.git/codecast/checkout-run.json` (`checkoutRunHold.ts`): the starting
`cast flow run`'s pid and start time until its run exists, then the run's id
(a `--foreground` run holds it by that pid while it runs here, and by its id
when it stops at a person's gate). A second `cast flow run --checkout`, or
`cast ship checkout` with `flow` set, is refused before it freezes anything
while that run is pending, running or paused, naming it. A hold whose starter
died, or whose pid now belongs to a process that started at another time, or
whose run ended is stale and taken over, so nothing has to clear it. A stale hold is moved aside and
read again before it is deleted, so two passes that both judged it stale
cannot delete each other's fresh hold: one takes the checkout and the other is
refused.

## The level sweep

Every minute the daemon fetches each checkout a session runs in and, when the
repo set `level = true`, levels it onto upstream (`land/levelSweep.ts`). It
stands back while a ship holds `.git/codecast/ship.lock`, during a rebase or
merge, off the upstream's branch, and when the checkout holds commits
upstream lacks. A checkout whose own commits upstream already holds by
content (pushed from a detached worktree) is levelled: `git cherry` marks
them, and that state used to block every Convex deploy from the tree.
`cast config level_checkouts_enabled false` turns the sweep off on a machine.

A level is all or nothing: one file changed here and upstream without a
clean three-way merge holds the whole checkout where it is, because moving
HEAD past a file still at its old base's content is the stale copy above.
A file that already carries upstream's change is kept as it is even when its
own edit sits beside upstream's hunk, where the merge reads a conflict, but
only beside hunks where upstream added lines and removed none, or when the
edit only deletes lines. Beside a hunk where upstream removed lines, an added
line could be an edited copy of what it removed, which no reading of the lines
tells from an edit to its neighbour; keeping it would revert upstream's change
on the next ship with nobody told, so the file holds and is settled as below.

A change the change flow froze from this checkout's edits lands from its own
worktree and leaves those edits here. So Land levels the checkout right after
its push (`levelAfterLand`, `cast ship land`), while the session that wrote
them is still awake. Before it does, each file of the change whose disk still
holds exactly the frozen blob gets that blob recorded as its base in
`.git/codecast/level-bases.json` (`land/levelBases.ts`). A level then merges
the file from the frozen blob rather than HEAD's: the disk equals the base,
so main's rebased copy of the edit is written, where a merge from HEAD's
content conflicted whenever main had also moved nearby (the Nov 26 freeze
that held a checkout 723 commits behind for 16 days). A file whose disk is
anything else keeps HEAD's base, so a base is never a guess, and a file put
back to HEAD's content takes main's version whatever its base. A base applies
only once the level's target holds the commit that landed, and is dropped
once HEAD holds it, whatever moved HEAD there. Every level of the checkout
reads the record the same way (`levelWithRecord`): the sweep, Land and
`cast land level`. When another file holds the level at Land, Land
logs it and the record waits for the sweep, which uses it once that file is
settled; the holding file is settled as below.

A copy of a version upstream shipped between HEAD and the level's target is not
a conflict: upstream's version replaces it, also when the file was added since
HEAD. A version older than HEAD's still holds, since it may be a deliberate
revert.

Once a file has held the level for 30 minutes (`LEVEL_STUCK_FILE_MS`), the
checkout report settles it (`land/checkoutReport.ts`, `settleBy`) by whether
the session that wrote it last is around, as the ship pass attributes files.
Around means in the middle of a turn, or its transcript moved within the last
30 minutes.

- **Nobody is around** (the writer finished, or no session wrote the file) and
  the file itself has not been written for 30 minutes: the daemon sets the edit
  aside (`land/setAside.ts`). It commits the held files, exactly as they are on
  disk, on top of HEAD under `refs/codecast/set-aside/<time>-<sha>`, then levels,
  letting upstream's version replace a file only while its disk still holds the
  blob that was saved. No agent runs and no model is called. The writer is told
  once, and only if its transcript moves again within 14 days, so a session that
  never comes back costs nothing. Files no session wrote get one finding on the
  repository's project, saying where the edit is.
- **The writer is around**: it is asked once to merge its own files
  (`tellWriters`) and has an hour from the ask (`LEVEL_IDLE_WRITER_MS`), also
  when it stops before then. If the file is still unmerged after that, and the
  writer is not in the middle of a turn, the edit is set aside: a writer still
  around is told at once, one that stopped when it comes back. A file that leaves the hold and conflicts again
  later is asked about again, with a new hour: `left` counts the times files
  left, and is part of the ask's client id here and on the pipeline page. A
  writer that cannot be asked keeps its edit until it finishes.

Nothing is asked or set aside until every transcript that could name the writer
has been read; what is read is kept, so each pass gets further. A file that has
held for 4 hours whatever the reason (`LEVEL_UNSETTLED_MS`: always being
written, a writer never quiet, a path that is not a file) gets one finding an
episode. The save is recorded in the daemon's state before the level moves
anything, so a daemon stopped partway still finds which files were replaced
(`confirmAside`) and tells their writers.

A level is all or nothing, so edits are set aside only when that frees every
file it is held on; until then the others wait for the writer being asked. To
bring an edit back, read it with `git diff <ref>^ <ref>` or `git show
<ref>:<file>` and redo it on the current version.

This replaced an agent started after an hour to do the same by hand: 38 of them
ran on one Mac in 11 days, 717 model calls, nearly all to save an edit and take
main's version.

An episode is the set of files. It ends when the checkout levels or the sweep
stops levelling it for good (the repo turns it off, a worktree, off the branch,
commits upstream lacks). A ship, a rebase or an unreadable HEAD only pauses it:
the checkout shows off meanwhile, and the episode carries on after. A level
whose HEAD moved off its base asks nobody.

Each writer's brief (`heldBrief` in `land/levelConflicts.ts`) names up to eight
of its conflicting files and points at a list file holding all of them. It
says the other conflicting files are not its own, and that an edit left
unmerged for an hour is set aside.
It lists the upstream commits that touched its files, and it points at a
three-way merge with conflict markers for each file under
`.git/codecast/level-conflicts/<path>`: upstream's version when the file was
deleted here, none for a binary file or a symlink. The way out is one: bring
upstream's change into each file by hand, from its merge file or `git show
<upstream>:<path>`. The brief forbids pull, merge, rebase, stash, checkout,
restore, reset and commit in the shared checkout, where other sessions'
uncommitted work lives. Once the files carry upstream's change, the next
sweep levels by itself and clears the merge files. The words are
`levelAskWords` (`contracts/checkouts.ts`), which the pipeline page's ask
shares: sent from the page, with no list or merge files, it names every file
and the `git show` of upstream's version of each.

The brief is a machine wake from codecast's level sweep (origin
`scheduler`), so it leaves the writer's pinned state and a hidden stash
alone, and it revives a killed writer. Its client id (`levelAskClientId`)
comes from the device, the checkout, the episode, the writer and which files
are its own, so a held file that changes hands is a new ask. A retried
send lands once, and a writer already told from the pipeline page, whose ask
carries the same id, is answered with that ask rather than a second. A send
that takes over 10 seconds counts as failed. A failed send is not recorded as
told. It is tried again after 1, 2, 4 ... minutes, at most an hour apart, for as
long as the episode lasts, and each failed try is logged once; only a refusal
no retry changes gives a writer up. The episode, who it told (`told`, which
the checkouts page shows), the failed tries and who the server will never
deliver to are kept in the daemon's `checkout-state.json`, so a
restart neither forgets nor asks again. Merge files already made against the
same upstream commit are left as they are, since the writer may be resolving
one.

Known limit: a teammate's session gets no brief. The server delivers this
machine's messages only to its own user's conversations, so such a writer
(like one whose conversation is gone, or a hosted one) is
named in the daemon's `[LEVEL]` log line, left out of `told`, and not asked
again this episode. A shared checkout's writers are normally the person's
own sessions.

A level that raced a writer (a file kept changing while it moved) leaves
HEAD on upstream and that file without upstream's change, which would revert
upstream's change when shipped. The next sweep finds the checkout level, so
the sweep briefs that writer at once (`briefRacedStale`), with the merge
saved under `.git/codecast/level-stale/<path>`. A later level does not clear
those files; the sweep prunes them a day after they were written.

## Fix forward

A pass checks only what is fast; CI runs the rest after the push. A standing
`check_failed` trigger on the GitHub CI source wakes a session with the
failing run, maps each commit in it to its session through the
`Codecast-Session` trailer, and either hands the failure to that session or
fixes it and ships again.
