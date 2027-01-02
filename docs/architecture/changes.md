# Changes: one object from edit to live

A **change** is any work heading to production, whatever carries it: edits
still uncommitted in a checkout, a branch (in a worktree or pushed, with or
without a pull request), a shared checkout's pass, or a commit on main. Every
surface that names one draws it the same way: one chip whose track says how
far it has gone and whose last word says what is happening now. One that is
shipped or named also has a record with its own id, `chg-N`, and its own page.

CH1 to CH5 say how a change is read. CH6 to CH15 say what is recorded, how a
change is found, shipped, landed, shown and shared, and the order it rolls out
in. CH16 lists every name the code uses and CH17 the steps it is built in.
Sections are numbered so code can cite them.

## CH1. Five stages

| Stage | Done when | What it reads |
|---|---|---|
| Work | the change has left the checkout: pushed, or handed to a ship pass | checkouts (pipeline.md PL6: uncommitted paths by writer session, ahead of main), the session's state |
| Check | CI and review passed on the head that lands | the pull request's checks and review, else main's CI on the commit |
| Land | the change is on main: merged, pushed or replayed by a pass | `commits.main_at`, `pull_requests.merge_commit_sha`, GitHub's auto-merge |
| Deploy | a deploy carrying it has gone live on every target it touches | deploy reach (deploys.md DP16) |
| Live | every touched target runs it | deploy reach |

The stages never change order or number, whatever the vehicle, so a reader
learns one track. A stage a vehicle skips (a direct push has no review) is
drawn passed and says so on hover; CI that ran after landing reads as Check
with "after it landed".

## CH2. Now: one word, one tone

Every change has exactly one **now**: the stage that holds it and the state
it is in there. Its tone is the same on every surface:

| Tone | Means | Examples |
|---|---|---|
| yellow | in motion, nobody needs to act | editing, checking, landing (auto-merge), deploying 6m |
| muted | waiting its turn, or on whoever ships it | queued, not live yet, not shipped, draft |
| blue | a person must act | ready to land, needs review |
| orange | sent back to the session that wrote it | changes asked, conflicts, behind main, rolled back |
| red | failed and stopped | checks failed, deploy failed |
| green | live everywhere it goes | live |
| dim | not going anywhere, or not known | dropped, closed, unknown |

Failure pops: a red now wears the strong tint and heavy glyph deploy pills
already use. One separator, `·`. Times are elapsed while in motion
(`deploying 6m`) and absent once settled.

A stage can also be **unknown**: a dim hollow pip that never counts as passed.
Its line says which of three causes it is: still loading, unreadable by this
reader, or no record. Deploy reach is read, unread or unreadable, and only a
reach that was read and names no target gives a green `landed`. A stored
landing with an unread reach says Land is done and Deploy is unknown.

A change in a flow run reads its now from the run. This table is closed: a
run state with no row here fails a test in `changeLifecycle`. **Your** means
the viewer can answer it (`canAnswer`); the same state seen by anyone else has
no button.

| Run state | Stage | Word | Tone | Who acts | The one action |
|---|---|---|---|---|---|
| reserved, no run yet | Work | not started | muted | nobody | none |
| run starting | Work | starting | yellow | codecast | none |
| check, Local CI or CI running | Check | checking | yellow | codecast | none |
| review running | Check | reviewing | yellow | codecast | none |
| the session is fixing what was found | the stage that found it | fixing | orange | the session | Open the session |
| the session is blocked and asks you | the same stage | asks you | blue | you | answer its card in place |
| the session is blocked and asks someone else | the same stage | asks `<name>` | muted | that person | Open the session, when no card of theirs is on the page |
| a card you can answer | Land | your call | blue | you | answer the card in place |
| a card someone else answers | Land | `<name>`'s call | muted | that person or role | none |
| a card this reader does not hold | Land | waits for approval | muted | not known | none |
| landing | Land | landing | yellow | codecast | none |
| in line behind other landings | Land | in line | muted | codecast | none |
| held while main is red | Land | main is red | muted | main's fixer | Open the red run |
| the merge is off, or handed to a role | Land | with @`<role>` | muted | the role | Open the role |
| the landing could not be confirmed | Land | landing unknown | dim | whoever shipped it | Open the attempt |
| stopped, and nobody has it: it can resume where it stopped | the stage it stopped at | stopped | red | you | Resume |
| stopped, and nobody has it: it has to run again | the stage it stopped at | stopped | red | you | Ship again |
| stopped, and a session has it | the stage it stopped at | stopped, a session has it | orange | that session | Resume or Ship again |
| stopped, and it waits for something or restarts by itself | the stage it stopped at | stopped, and what it waits for | muted | nobody until then | Resume or Ship again |
| stopped by a person | the stage it stopped at | stopped by `<name>` | muted | you | Ship again |
| whoever drove its run gave it up | the stage it stopped at | given up | muted | nobody | Ship again |
| on main, the deploy is held for a person | Deploy | deploy held | blue | you | open the deploy's own press |
| on main, waiting for a deploy | Deploy | not live yet | muted | whoever deploys | none |
| deploying | Deploy | deploying | yellow | codecast | none |
| the deploy failed | Deploy | deploy failed | red | you | Open the deploy |
| a target went back | Live | rolled back | orange | the session | Open the deploy |
| live on every target | Live | live | green | nobody | none |
| landed, nothing deploys it | Land | landed | green | nobody | none |
| live or landed, then reverted | Live, or Land when nothing deploys it | reverted | orange | nobody | Open the change that reverted it |
| dropped | the stage it had reached | dropped | dim | nobody | none |
| none of the facts are readable | the last known stage | unknown | dim | nobody | none |

Once the change is on main, only the run that landed it can hold its now, and
only until a deploy has the change: a run that stopped at Check before someone
merged by hand was overtaken. A run's own word is not enough for a landing (the
record says it, CH9), for a passed Check (one of its checks or its reviewer
finished and it went on from there) or for a green `landed` (its reach was
read). A reader who cannot see its live run is told only that one is going, and
is never told the review or the landing is their turn: that stage reads
unknown. A list that has not read the runs of a change something took out says
the same. A deploy left for a person nobody names reads `deploy held`, muted,
with the step that was left as its line.

A change with no run keeps the states CH1's sources give it (`needs review`,
`ready to land`, `conflicts`, `not shipped` and the rest). One whose pull request someone
closed reads `closed` and stays open (rule 6): it is dropped only by a person.

## CH3. The chip

`[vehicle] name  ▪▪◉○○  word`

- **Vehicle glyph**: branch (whether or not a worktree holds it or a pull
  request names it), pull request (when the reference is `#N`), commit,
  pass (a shared checkout's uncommitted work, every session's at once).
- **Name**: the branch, `#N`, the short sha, or `<folder> checkout` for a
  pass.
- **Track**: five pips. Passed stages solid neutral, the now pip in its tone,
  stages ahead faint. A live change is five green pips; nothing else is.
- **Word**: the now (CH2), at most three words plus a time.

The hover card is the whole journey: each stage with its one line (who wrote
it and how much, which checks, what merged and when, each target's deploy),
the writer sessions, and links to the pull request, run and deploys. A change
with a record leads with its title and `chg-N`. The stages it has not reached
share one row, a dropped one leaves out the stages that say nothing and leads
with why it was dropped, and no place is linked twice.

## CH4. Where it draws

- **Messages**: a branch name in inline code, written with a `/`
  (`evals/budget-checks`), draws the chip when the repository knows it: a
  checkout reports it, a pull request heads from it, or GitHub lists it. A
  bare word is never read as a branch: too much inline code is one. GitHub
  lists a repository's newest hundred branches only, so when the list was cut
  short a branch-shaped name none of these hold is compared with the default
  branch on its own (at most eight names a conversation), and draws as a
  pushed branch when it has commits main lacks. A pull request or commit
  reference (`owner/repo#N`, `owner/repo@sha`, `#N`) keeps its pill and its
  hover card, and says its state without words. A pull request wears the
  face its chips wear (`prFace` in `lib/prStateGlyph.ts`, read off its row by
  `prRowState`): its glyph is open, draft, merged or closed, and after its
  name a glyph in whose-problem color says what it waits on (checks running,
  review, changes asked, failing checks, conflicts, behind, ready) or, once
  merged, how far its deploy got until it is live. A closed one, and a merged
  one that is live or deploys nothing, dims like an answered decision. The
  pill's body stays the pull request's green; the chips on inbox cards and
  above the composer take the state's color whole. A commit, once its deploy
  reach is read, draws the same track the Branches page gives it, then the
  now's glyph in its tone (`useRefLifecycle`, `ChangeSegment`). The state's
  words are the label, the tooltip and the hover card's headline, never text
  on the line. The
  same rule holds for every reference in prose: a branch's chip draws its
  track and glyph, a deploy pill its state icon and, while it moves, its
  elapsed time.
- **Branches page**: the lifecycle grid (`ChangeBoard`): a row per change,
  the five stages as columns with one track across them, each cell's two
  words under its slice, grouped by who acts next: Needs attention (red, blue,
  and a rollback), Moving (yellow, orange), Waiting, Live, then Parked and Closed
  folded. A change is parked when nothing is moving it: committed and never
  shipped, pushed and never checked, or untouched for three days (a session's
  write, a push, a commit). A landed change, a failure and a person's turn are
  never parked. Below the grid, every branch GitHub lists, each with its chip.
- **Deploys page**: the Shipping column (`ShippingColumn`), beside the deploys.
  It is the list of changes (CH13) filtered to the page's repositories and to
  what is not on main yet: one card per change, drawn with the same track, then
  each open pull request no record holds. The column also reads signs of life,
  account limits and the merge queue, which no lifecycle does: where it knows
  better (a run gone quiet), its own word stands on the track and the
  lifecycle's is left out, so a card says one thing (`lib/deploys/cardNow.ts`).
  A change with no movement for a week folds. Mine keeps the viewer's own work in both columns, and the ID switch
  picks which references each deploy lists. Both ride the address (`mine=1`,
  `show=`). A row a link names (its pull request, a commit, its branch, or a
  session that wrote it) is drawn whatever the filters say. What has landed and
  waits to go out is in the deploys column. A change's owner is its record's
  owner; a row with no record takes the strongest fact it joins: its pull
  request's author, else the people whose sessions wrote it, else the devices
  its checkouts sit on, else its commit's author.
- **Phone**: the same rule, drawn as text so it wraps with its line: a pull
  request or commit pill gets the track and word after its name, and a branch
  named in a message draws whole (glyph, name, track, word) from the session's
  repository (`components/ChangeText.tsx`) when a checkout, a pull request or
  a deploy queue knows it. GitHub's branch list and the one-branch compare are
  web-only reads, so a pushed branch nothing else names stays code on the
  phone. A branch with a pull request opens its screen; skipped stages are
  dashed and a waiting one hollow, as on the web.
- **Motion**: none. A chip sits in transcripts and list rows, which run no
  infinite animation (CLAUDE.md typing budget): a change in motion wears its
  tone, and its grid slice static stripes.

## CH5. The rule and its facts

`changeLifecycle` in `packages/shared/changeLifecycle/lifecycle.ts` turns a
change's facts into its stages and its now. It is pure, and the only place a
lifecycle word or tone is chosen, so the web, the phone, the CLI and a public
share say the same thing. `packages/web/lib/changes/lifecycle.ts` re-exports
it. `packages/shared/changes` belongs to the daily edition.

The facts come from rows that already exist:

- **The record** (CH6), for identity, links, the landing and the close.
- **The run** (`ChangeFacts.run`). A run row records its branch, repository,
  pull request, landing, merge, verdicts and stations. `lib/ship/journey.ts`
  reads it, `shipStageOfNode` maps each station to a stage, and
  `runFactsOf` hands the result to the lifecycle as a `ChangeRunFacts`.
- **The pull request**, read by `lib/changes/pullRequest.ts` for the grid and
  the pills alike.
- **Checkouts** (pipeline.md PL6) for edits, worktrees and a shared checkout's
  pass; GitHub's branch list for pushed branches; the deploy targets' queues
  for commits on main; deploy reach (deploys.md DP16) once a change has landed.

`lib/changes/assemble.ts` builds the board from these and joins each derived
row to its record (CH13). It holds pull requests finished in the last seven
days, so a change's own page never depends on it: `codeChanges.get` returns the
facts for one change by its links, however old it is.

## CH6. The record

The record holds identity, links and the two ends of a change's life. Stages,
words and tones are never stored.

| Stored on the change | Read from elsewhere, never copied |
|---|---|
| short id, title, summary | the five stages and the now (CH2) |
| workspace key, team (routing), owner | CI, review, stations and verdicts (its runs, its pull request) |
| repository, branch, worktree name, what it was made from (`source`) | cost (its runs) |
| the session that hears about it, the session that asked, its writers | deploys and reach (deploys.md DP16) |
| one optional task, its pull request's number, its current run | files and commit subjects (CH12) |
| frozen base and head; landed shas and time | what later fixed it (`landed_changes.fixed_by`, by sha) |
| dropped: when, by whom, why | whether the pull request is open, draft, approved or closed |

The table is `code_changes` and its module `codeChanges.ts`, because `changes*`
in Convex and in the store belong to the daily edition. People read "change".
Union's `cr-N` objects are asks, and the interface calls them requests; a
`chg-N` is the code.

CH6 to CH14 state twenty numbered rules. The code cites them by number, and
`changeRules.test.ts` holds them against every start and what follows it. They
rest on three choices: a run has its change from its creation or never has one,
a change never moves (its branch and its readers are written once; rule 4 has
the one exception), and no
switch decides which rules judge a row.

**Rule 4. A branch is one change's**, whatever workspace that change is in, from
its first run or pull request until it lands. It is written once and never
cleared or moved. After a landing the name is free for a new change; after a
Drop it is never used again. A fork's branch is `owner:branch`, and the default
branch is nobody's. A run on a fork's branch may say its bare name, and the change
keeps the full one (`onBranch`).

It has one exception. A machine may have to keep an old worktree that holds the
change's branch, and then no run can start there. While the change's current run
is still at its start, with no pull request on the branch, that run moves the
change to a new branch at the same commit (`moveRunBranch` in `lib/runChange.ts`,
asked by the CLI's `startPlacedChange`). The new branch may not be another
change's, and the old one is free again. No review has run yet, so no approval is
carried over, and rule 8 holds: a run lands only its own change, from the change's
branch, at the commit its review approved.

`holderOf(repository, branch)` in `lib/changeGate.ts` is the one place that says
whose a branch is: the open change on it that a run or a pull request started
(`started_at`), else the one that took it last (`branch_at`), however old the change
itself is. A change made for a branch before anything ran on it does not
hold it. The default branch's name is what the caller sends (`default_branch`),
what GitHub says, or what a checkout in the same workspace published, and always
`main`, `master` and `HEAD`.

**Rule 6. A pull request belongs to the change on its head branch.** Its number
is written on that change only while the pull request and the change are both
open, is never linked by hand, and stays with a change that landed or was
dropped. An open pull request with no change on its branch makes a team change,
owned by its author, except where a run without a change already shipped that
branch: that one stays a plain pull request row. One whose author is not on the
team stays a plain row too, since its change would have no owner.

Closing a pull request ends no change and frees no branch. A change that has a
closed one takes the next one opened from its branch.

**Rule 16. A title and a summary come from the start or from a person.** Failing
those they are taken once, when the change is made, from a task or a pull
request every reader of the change can read, else from its files or its branch.
Nothing refreshes them later.

| `title_source` | Title | Summary |
|---|---|---|
| `person` | as edited on the page or with `cast change edit` | the same |
| `writer` | what the shipping session gave (`cast flow run --title --summary`) | the same |
| `pull_request` | its title | its first paragraph |
| `task` | the task's title | none |
| `files` | `Edits to <file> and N more`, or `N changes from <folder>` for a pass | none |
| `branch` | the branch name | none |

The table is in order of strength. A session's own title is never used, since a
private session's title would reach everyone who can read the change. Words a
later start brings replace the first ones, unless a person wrote those.

**Writers** are rows of their own, `code_change_writers`: the change, a session,
the files it wrote and the subject of its commit. A session's change has one. A
shared checkout's pass has one per session, and that is how each session's page
finds the pass that shipped its part. `writer_conversation_id` on the change is
the one session that hears about stops. For a pass that is the session that
asked for it.

**The two ends are each written in one place.** `landed_at` and its shas are a
projection of what was seen on the default branch, and only
`recordChangeLanded` (CH9) writes them, never from a sha a run pushed and has
not landed. `closed_at` is a person's Drop and nothing else, and only
`dropByPerson` writes it. **Open** is `changeOpen`: neither of the two. A landing
outranks a Drop. A run reports every few seconds, and those reports never write
the change, because each write would wake every pill that draws it.

## CH7. How a change is made and a run gets one

A change is made by:

- a start of a flow that ships (`sourceTakesSessionChange`): from the CLI, the
  web or a role's sweep;
- an open pull request (rule 6), however GitHub told of it: an event, the App's
  backfill or a fetch;
- `cast change create`.

Uncommitted edits, unnamed branches and a checkout nobody has shipped stay
derived rows on the board with no id.

**Rule 1. The switch.** `change_minting` decides one thing: whether a new change
record may be made, `cast change create` included, in every repository or in the
ones it names. A record that exists is found
and finishes by these rules whatever the switch says later. Where no record
exists, everything works as it did before changes.

**Rule 2. A run has its change when it is created, or never.** A start takes the
change it names, else the one on its branch, else its session's open change that
is not shipping, else its task's one open change, else a new one. If that change
cannot be taken, or there are several, the start is refused in words and no run
is made. The start and the run are one mutation, for the web and a role's sweep
too.

`startOfRun` (`lib/runChange.ts`) runs inside `createRunCore`, and
`resolveChange` (`lib/codeChangeWrite.ts`) finds or makes the change:

| The start says | Finds | Else |
|---|---|---|
| a change, `chg-N` | that change; one that landed only sees its deploy through, a dropped one is refused | not found |
| a pull request | the change on its head branch | makes one |
| a branch | the change that has it, else one made for it and not started, else the session's, else the task's | makes one |
| the shared checkout (`--checkout`) | the open change with that device and folder in the session's workspace | makes one |
| the session's own edits | the session's open change that is not shipping, else the task's | makes one |
| a task alone | the task's one open change, shipping or not | makes one |

A session's or a task's change is taken only when it is in the same workspace and
repository, on the start's branch or on none, and for the start's task or for
none. With several left, the refusal lists them and asks for `--change`. A
session can have two changes in flight, and never the same edits in both: a start
whose files a live change of the session holds is refused and names it; `--only`
ships the rest. So is a start that does not say its files while such a change is
live, or one beside a change whose file list is missing or was cut.

A run's first report names its branch when the start could not, and the change
takes it then. A run that reports another branch than its change's is stopped.

**One change, two callers.** Uniqueness comes from reading the index inside the
mutation: Convex retries the second of two conflicting transactions, and it then
finds the first one's row.

A named change with no code yet takes the uncommitted edits of the session that
named it, or of the session that ships it when it was named from a shell. Code
named beside it (`--branch`, `--session`, `--checkout`) is taken instead. Edits
are never frozen as a change whose branch a person made.

`started_at` is set when the first run, commit or pull request attaches. A change
without it holds no branch and no task and stays out of lists, unless a person
made it with `cast change create`.

**Rule 3. Who gets no change.** A flow that only checks, reviews or evaluates; a
start from, or a machine with, a cast that does not know changes
(`CHANGE_MIN_CLI`); and a person outside the team that follows the repository.
Those runs behave as before changes, apart from rule 5. A run with a change is
never handed to a machine whose cast does not know changes.

**Rule 5. A shipping run with no change** is stopped at its first report, and
refused at every door (CH10), when the newest change on its branch, or on its
pull request's head branch, is open or dropped, or landed after the run was made.
A start on a branch with any live shipping run is refused when it has a change, when
changes are being recorded, or when a change once took the branch. The stop says what to
do: `Start it again; if the cast on this machine is old, run cast update first`.

## CH8. A change and a task

A task says what is wanted; a change is code on its way to production.

**Rule 17. A change has at most one task**, in its own workspace when linked, and
a task any number of changes. The link is a pointer a person or a start sets. It
can be taken off at any time and grants nobody anything. A run's blockers, review
and stops are copied to that task only while it is still the change's task and
both have the same workspace key at that moment (`taskStillOf`). The copy is for
reading, and nothing decides by it. A run's verdict is stored on the run,
whichever command filed it.

**Rule 18. A carrier.** A flow that needs a task and has none gets one, made by
the server with the run (`carrierFor`), in the change's workspace, titled `Run of
chg-N`, linked to no session. `carrier_of` on the task names the change, and
`task_id` on the change stays empty. It ends with its change. It is `ephemeral`
(task-graph.md TG9), so lists and counts leave it out, it is ready for nobody, and it
is quiet but for a card that waits on a person.

**Rule 19. A task that has changes closes by one function, `settleTask`.** Nothing
may hold it: no started change that is neither landed nor dropped (one whose pull
request is closed does not hold), no live run, no other open pull request of its
own, no question waiting on a person. Then it closes if work landed since it was
last reopened, was not reverted, had a ship verdict on its own run (or changes
asked, fixed and landed by that run, where the flow reviews once), a covering
Ship, or the task's own approval, and no run failed after the landing. If only
the verdict is missing it goes to review for a person.

`settleTaskOfChange` asks after every landing, Drop, pull request end, run end,
answered question, link and unlink, and the daily `repair` asks again for what a
missed event left. The verdict is the newest one any run of the landed change
holds. A Ship covers when the run that landed it did so on that person's word, or
when the card showed the commit that landed or one a recorded rebase leads from. An
agent's hand-off is neither, so a handed-off task goes to review. It goes there
once: a person who moves it on has the last word until something else lands.
A pull request or a run counts as the task's own only when the task's branch, run
or trailer names that work (`ownChange`); one that only mentions a task neither
finishes it nor keeps it open. An approve from before a reopen
counts for nothing.

A merge a person made by hand is on main whatever became of the run that recorded it, so
that run's failure does not hold the task unless its deploy was stopped. Only a person's
move of the task counts as moving it on; codecast's own does not. A run that names another
task than its change's settles both when it ends (`settleWorkOf`).

A failed run blocks the task, and a finished one hands it to a person, only when
no other run of the task or its changes is live. A problem of the line closes by
its run (`tasks.cause`), whatever changes it has. A task with no change keeps the
rule it had (`closeApprovedLanded`).

## CH9. Landing

`recordChangeLanded(ctx, landing)` is the one writer of a landing. Three places
call it: the default branch's push (`githubWebhooks`), a pull request merged
into the default branch (`landMerged`), and the merge a run records
(`recordMergeCore`, `observed` landings included). The daily `repair` tells one
nobody told. A pull request merged into
another branch lands nothing.

**Rule 20. A landing is matched by exact facts.** The changes a commit carries,
within the commit's repository, are found by the first of these that answers. The
landing is stamped on that change wherever it lives, a dropped one included,
because main is the fact:

1. a run whose `landing.sha` or `merge.sha` is the commit;
2. the commit's `Codecast-Run` trailer;
3. the pull request's number on the change;
4. the branch the commit came from, when that branch's recorded head reached the
   default branch in the same push;
5. a `Change: chg-N` trailer.

A push reads the repository's live landings once for all its commits, and reads
nothing more where no change is on record.

A branch cut from another carries that one's first commits to main, so a commit
alone does not land the branch it was first seen on. Each push to a branch writes
its head on the change there (`head_sha`, `recordBranchHead`), and a change
whose own pull request is open lands by its branch only when that head is on
main. The CLI also sends the head the branch had when the change was named from
it. So a branch rebased by hand and landed without another push of it is not
matched by its branch; its run, pull request or trailer still finds it. A change
with no head on record lets its commit answer for it.

A hand-off whose change is on main counts as landed too, so the task is not
listed as handed off and stranded (`strandedHandoffs`).

It then stamps `landed_at`, `landed_sha`, `landed_base_sha` and `landed_shas`
(the commits in order), calls `recordLanded` for the linked task, and runs
`settleTaskOfChange`. It is idempotent by sha. Another commit of the same push,
run or pull request joins `landed_shas`; any other landing is another change's.
A change in someone's own
workspace is stamped by the same push: it writes only a sha and a time that the
repository already holds. A change is stamped only when it may follow the
repository's team (`changeMayFollow`, CH14). A dropped change is stamped by its
branch only when its own recorded head reached main. Branch names no longer have to carry `ct-N`, since the
stored link says which task the change belongs to.

A pass that lands work also in a writer's own open change lands that change too,
with the pass's commit (`recordLandedWith`). The machine that landed it says so
(`/cli/code-changes/replaced`, which answers `{ short_id, landed }`), once every file of the smaller change reads on
main as that change left it. It judges the changes this checkout froze, since
only they name their files (`tellReplaced`).

A commit on main whose message holds git's `This reverts commit <sha>`
(`revertedShas`) stamps `reverted_sha` and `reverted_at` on the change that
landed that sha. Every such commit is kept (`commit_reverts`), and a change is
reverted while one of its commits has a revert that stands, one no standing revert has
taken back in turn (`lib/changeReverts`). So a revert of a revert gives the change
back, however long the chain, and the answer is the same whatever order GitHub's news
came in.

A push to the branch that is heard after a later one leaves the head alone (`head_at`,
GitHub's own time for the push). When main's push was heard first, the branch's own
push finds its head on main and lands the change then.

**Deploys carry changes.** `deploys.carries[]` gains `change_id` and its
`task_id` becomes optional. `workspaceMergeWindow` reads merged runs and landed
changes, and drops duplicates by change. Every reader that compares carries,
runs or stops uses one key, `workKey`: the change, else the task, else the run.
Two missing ids are never equal, and a row that names a change is never the same
work as one that names none. A change with no task
is in no project, so it goes out with a deploy recorded from its marker and is
never in a project line's waiting set.

## CH10. Who may land

**Rule 7. A change names its one current run** (`current_run`). A start makes its
run current only when the present one is not pending, running or paused, and
`--force` does not get round it. A run that is not current is over: it is not
resumed, its card is closed, and its next report is answered with stop.

`runStarted` writes it in the mutation that inserts the run, so two starts at once
leave one. A run whose machine died has to be cancelled before another starts,
and the refusal names it. A problem of the line and a task whose runs have no
change keep the task's own lock (`liveRunRefusal`).

A cancel also ends a run whose card was taken back and that waits to present it again,
with a change or without one: its runner would go on with it (`runOver`).

**Rule 8. One function, `mayLand(run, head)`, is asked at every door**: resume,
reask, Rebase and land, clear, merge check, merge proof, direct landing, a role's
merge, the `approval` status, and every merge codecast makes on GitHub: its app's, a
person's press on Merge and `cast pr merge`. It is asked again in
the last step before the push, for every change in a batch. A run with a change
passes only if it is current, reports the change's own branch and pull request
(before the change has one, a pull request from its branch), and the change is open. A run with none passes unless rule 5 stops it.

`mayLand` lives in `lib/changeGate.ts` with `holderOf`, `isCurrent` and
`looseRunRefusal`, the only place these questions are answered. A door never reads
`closed_at`, `landed_at` or `current_run` to decide a landing itself.

**Rule 9. That last question marks the run as landing** (`landing_asked_at`). A
Drop is refused while the change's current run has that mark (`chg-N is going onto main
now; try again in a minute`), so a Drop comes either before the push or not at all. A
run that was cancelled, or whose machine died, with the mark on it may still have its
push under way and will not say so: for ten minutes after the yes it holds off a Drop
and another run's start (`goingOntoMain`).

Land asks it at `/cli/workflow-runs/ask-landing` with the commit it cleared, for
its own run and then for each run in its batch. It asks before each step that reaches
production ahead of the merge (a backend deploy), and again straight before the push: a change
dropped by then never runs in production, and a Drop pressed later waits (`landingMarks` in the
CLI's `workflow/landingAsk.ts`). A caller that names the mark it holds renews it. The mark on a
run carried in another's batch (`landing_carried`) outlasts the run's own visit to its station,
and holds for ten minutes after the last time it was asked for. So does a mark given to anyone but
the run's own account, one a merge on GitHub took, and one a stopped run is resumed with. The server answers whoever may merge the
run with `cast line merge`: its owner, whoever may use the role behind it, and for a run
with no role whoever reads it. It answers anyone else only while they hold the
repository's lease and that run waits in its line, and then says no more than yes or no. A run told no stays out, and the batch is made again without it.
`cast flow merge` and `cast line merge` ask it before they merge, from whoever's account. The run's own mark goes when the
station that asked ends, and any mark when its push or merge does not go through. A caller takes back only the mark its own yes gave it, and a refused ask leaves
whatever mark is there. A yes while another landing of the run is marked moves the mark and
gives none, so neither caller clears it and it stands until the station ends. No answer is a no.

A merge codecast makes on GitHub asks through `lib/mergeAsked.ts`
(`changeMerges.askMerge`), for whoever pressed it. It answers for the change's current
run, and for the run that reported the pull request while a newer one is live. A current run
that has ended and reported another pull request, since closed, is not asked. It is also
refused while that run, when it has a change, waits on a person's answer to a card that
offers Ship, and when rule 12 would refuse Land the same commit: after a Revise or a Drop
answer, or for a commit the Ship does not cover. No station checked this merge, so it is held to
the newest answer a person gave on the change also when its run asked nobody: a commit that answer
does not cover needs that run's own review. Only a person signed in to the app who presses
Merge passes that last check, since the press is their own and newest word on the head they
see; a token's merge (`cast pr merge`) is as often an agent's. One with no change merges as before
(rule 1), and the merge takes its card back. It asks about the head it then merges, and takes back only a mark it set itself; one that stood is moved and stays.
Turning auto-merge on asks the same question once (`changeMerges.mayMerge`).

The Merge review says so before the press where the page holds that card: it cannot be
confirmed, and its first row opens the card. A refusal while the run waits at any card
the reader may open leads there in one press too (`hooks/useMergeCard.ts`, web and phone).

**Rule 10. After a landing, the change's current run goes on only at the first
station after Land** (deploy, watch), never at Rebase or Merge. Recording a sha
that is already among the change's landed shas is always allowed.

A run still going when its own pull request is merged on GitHub is not stopped for it. Its
Merge station says which commit GitHub made (`merged_sha`), and clear, merge check and
record let the current run go on from that commit, also when the server knows the landing by
another one. A station that waits its turn meanwhile reads the pull request again when it is
told the change has landed, or when its commits no longer replay. Nothing more is pushed.

**Rule 11. A Drop is a person's and is final.** In one transaction it closes the
change, stops its current run and any run without a change on its branch, and
revokes its approvals and untaken presses. A fork's run that gave only its bare branch name
is stopped when it is on the change's own pull request, since our branch of the same name is
another's. It also closes the pull request, unless
the person unticks that. The status of any pull request from that branch stays
pending: `chg-N was dropped`.

The transaction is all or nothing: a person who may not stop the change's run
cannot drop the change. A run without a change in another workspace stops in its
owner's name, since the branch was never its to ship. On GitHub a change that is
one person's is called `its change`, without its number.

**Rule 12. A Ship covers what the person was shown, and what the run that asked
does next.** A person's Ship covers the commit the card showed, rebases of that
commit which a run recorded and Land checked in git, and later commits the same
run makes that its own review passed, as that run is allowed to today (flows.md
FL4). For any other run of the change it covers only the shown commit and its
recorded rebases. Everything else asks again. A run that asked a person lands only
on a Ship that covers what it lands; that includes the card about a CI edit. The
change's newest answer from a person decides, so a later Revise or Drop ends an
earlier Ship. A role's Ship on a later card is no person's: it ends no Revise, and what
lands is still held to the person's own Ship. While the run's own card waits nothing of it lands, and a card still with its
readers waits the same. A run that asked nobody lands on its own CI and review, but never the
commit the newest answer sent back, nor a recorded rebase of it, reviewed again or not. A
Ship press on the change by the person who gave that answer, made after it, is their newer
word: the run lands as if nobody had answered. Another person's press overrules nobody.

`pauseAtGate` keeps the commit on the card (`shown_head`): what the runner sent, or
the newest commit the run's stations reported. `lib/shipCover.ts` answers whether a
Ship covers a commit, for the merge check, the merge proof and the CI-edit approval.
Where it does so through recorded rebases, the server returns them (`shown`) and Land checks
each in git. The rebases between the commit a run's own review read and the one it lands are
returned the same way. The last question before a push (rule 9) returns them too, for a
role's run as for a person's, and the caller takes its mark back when git does not agree. An
approval of a CI edit given in another run comes with its own (`ci_held.shown` in the merge
proof), and the Merge station checks them before it clears the run. A
rebase whose conflicts were settled by running the generators can be proven only at the pull
request station, which runs them; a direct landing or `cast line merge` refuses it. A run whose flow has no reviewer lands what it makes after its own
Ship, as before; where the flow has one that has said nothing yet, only the shown commit. A
question that names no commit, as an older cast's does, is about the commit the run's stations
last said. A run its own graph cleared to land was cleared for one commit and its rebases. A card from before `shown_head` covers only the run that asked it.
The `approval` status on GitHub goes on binding an approval to the diff it was
given on. One given on a pull request before any run names that pull request's change, so
a run of the change stands on it, and the change's Revise or Drop revokes it.

So a new run of a change that was shipped before asks again as soon as its code
differs from what the card showed, and the run that asked does not ask twice for
the fixes its own review passed. A run without a change reads its task's cards, as
before changes, less the ones that name a change.

**Rule 13. A Ship press names one change** when it is pressed, and the person
picks when there are several. The next run created on that change within the hour
takes it, once, wherever it was pressed; it is never aimed again. A change already shipping cannot be
pressed. A run with a change takes only a press that names it, and a run without
one takes only a press that names none. A yes given before the build is written
onto the next run created for its task, once.

A press and a yes before the build still approve before the final diff exists, as
they did before changes. That is weaker than rule 12, and kept on purpose: holding
them to the shown commit would add a press to every ship.

**The verdict lives on the run**, with the head it read. The reviewer's own
session files it with `cast flow review-verdict --verdict --head --note -`. The
note becomes a `review` entry on the change, and each finding line in it a
`review_comments` row filed on the change. The runner fills `$review_verdict` and
`$review_note` from the run, reading `ship` as `approve` and `rejected` as
`reject`, so the flows' edges keep their words. It fills them only from a verdict
filed since the review station last started.

**Land refuses a head no verdict covers** while `change_enforce` is on, and says
`would refuse` while it is off. A verdict covers the head it read, and every head
reached from it by rebases the run recorded and Land checked against git
(`verifyRebaseChain`). So:

- `rebase.sh` calls `cast flow record-rebase --from --to` before it pushes.
- `clearDirect` reads `/cli/workflow-runs/merge-proof`, as Merge does. It asks
  for a covering verdict only when the graph has a reviewer station that leads to
  Land (`review_required`), so a flow that never reviews lands as before. A flow
  that reviews once, whose way on from "changes asked" reaches Land past no
  reviewer (codecast's own), needs the verdict and no more: `ship` or `changes`
  answers for the fix and what CI asks for after it.
- The rebase and the run trailer Land itself adds under the repository's lease
  start from a head already cleared, and need no record.
- A direct run resumed at or after its Rebase station keeps its verdict across
  attempts, because the verdict names a commit and the commit is the same. A
  pull request keeps its rule that a new attempt gets a new review
  (flows.md FL4).
- A refusal exits 8, `unreviewed`, and the flow sends the change back to its
  review. A failed record costs one more review and never a wrong landing.
- `cast workflow resume --onto-main` records no rebase, so Land finds the new head
  unreviewed and sends it to its review.

**What these rules do not stop.** A person can merge a dropped change's pull
request on GitHub, or push its commits by hand, where the `approval` status is not
a required check. Auto-merge turned on before a Drop or a card is GitHub's to carry out, when
the pull request stays open. A merge made while no run of the change is live has no run to
mark, so a Drop in that moment is not held off. An old cast that says no branch, pull request or repository
cannot be matched to a Drop. Dropped code copied to a new branch is a new change,
which needs its own review and Ship.

## CH11. Runs without a task

`$change_id` is set for every change run that has a change. `$task_id` is always
defined, and empty when there is no task, so a script's arguments never shift.
`LINE_COMMAND_VARS` gains `change_id` and `run_ref`. A prompt or script that
needs one name for the work whichever it has says `$run_ref` (CH16).

**A flow opts in to running without a task** by saying `takes="change,branch"`.
A flow that says `takes="task,branch"` still gets a task, made as a carrier.
`cast flow validate` and the start of a run refuse a flow whose own `takes` opts
in while a station's script or prompt, or a file it includes, names `$task_id`.
`${task_id:+…}` and `${task_id:-…}` say what a run with no task does, so they
pass. A variant that only inherits the opt-in from the flow it extends, and a
repository whose own `[line.commands]` entry names `$task_id`, are not refused:
their runs get a carrier. Union's Change flow names `$task_id` in its `drive.md`,
its ship, prove, eval and preview commands and its preview tags, and codecast's
own names it in its check, so both keep carriers until their owners move each of
those to `$run_ref`.

New runs name their branch, worktree and run directory `<flow>-chg-N`, and the
branch `codecast/<flow>-chg-N`. The names are stored and looked up first, so a
`ct-` run keeps its own through every retry and resume. A machine whose
CLI does not know changes gets no run that has one (rule 3), so its runs keep the
`ct-` names. The branch is the change's all the
same: a later run freezes onto the branch the change is stored on, whichever of
the two names it has. A run
started from the library or the web carries the graph as written, so
`getForDaemon` rewrites it as it hands it to such a machine (`graphForRunner`).
A run that has started is never converted.

A session's own task is only a hint: the run carries the task its change is
linked to, a carrier, or none.

What a run says goes to `change_notes` through one helper, `noteOnRun`, which a
station reaches as `cast flow note "<text>" -t blocker|progress|review|note`
(`--on <chg-N|ct-N>` for work that is not its run's). The note says which run it is from. The
server copies blockers and the review to the linked task (rule 17) and answers whether it
did; a note it refuses is said nowhere. A run with a task and no change writes to the task,
as today.

A run's verdict is on the run, whichever command files it: `cast task verdict` from the
station that reviews a run with a change records it there too, on the commit the run last said.

A change can leave its task while its run goes on. From then on nothing said on
that run reaches the task: no blocker, review or card, neither why the run stopped
nor that it finished, and the task's status is left alone.

A run that stops leaves its change owed until it is live (`owedChanges.ts`), and
the record is the change's: with no task it is owed all the same, and a second
change on its task neither settles it nor takes its record. It ends when the
change lands or is dropped, or when a person drops its task; a task closed as done
does not end it. What the change's task waits for holds it, so a change that has to
wait and has no task is given one. The messages name `chg-N`, and the bell opens its
page. A session that takes the change over is started on its task, or on a carrier
when it has none that is open to that account. A run with no change stands for its
task, as before, and its record passes to the change's first run.

A stop, a machine that died, a red main and a missed deploy reach the sessions
that wrote the files named, else `writer_conversation_id`, else the session that
asked. A session whose person may not read the run hears nothing (`changeSessionToTell`), and a notice that a
change shipped shows its card's headline only to who may read the card. `standsForChange` is the change's form of `standsForTask`: this is the change's
current run, and the change is open, or landed and not reverted. A person asks a change's own run again by the change, with or without a
task (`queueReask`). `standsForRun` asks it of a run with a change and `standsForTask` of any
other. Automatic resume, supersession, shared stops
and the release sweep all read it.

## CH12. The page

The job: see where this change is, and do the one thing it needs from you. The
address is `/changes/chg-N`, open to everyone who can read the change, with no
feature flag.

1. **Head.** The kind in words and its glyph ("Change"), the repository and
   branch, a crumb up to the list. Then the title, `chg-N`, Share, and the task
   it is for as one row, `For ct-N <title>`, when there is one. A revert or a
   later fix is named here beside the now, as a link to that change.
2. **What waits on you.** When the now is the viewer's (CH2), the decision card
   draws whole and answerable, with its discussion, directly under the head. An
   answered card folds into the stage it settled.
3. **What and why.** The summary, then its writers, branch and pull request. A change
   shipped by its branch or pull request lists no writer: the session that shipped it is
   named, else the one that asked for it (`writersOf`), here, on its card and in the list.
4. **The track.** One track, the five stages of CH1. Each stage is pressable and
   opens its detail under it. Only the stage that holds the now starts open;
   when the change is live, none does. Check holds the attempts' stations, the
   checks, the review and its findings, and what each person's newest review of the
   pull request says (who asked for changes, in their words); Land the landing; Deploy and Live each
   target's deploy, version and address. A stage with nothing to open is a cell
   and no press. A held deploy has its Deploy press beside the target, or the
   fact that keeps it from this reader. Someone else's open card sits in the
   stage it holds. Notes and blockers sit in the stage
   they belong to. Older attempts are rows inside Check and Land. The stations'
   own track (`JourneyView`) draws only on the run page.
5. **The code.** Files with counts, opening to the diff in place, with the
   author's guide first when there is one.

| When | The code comes from |
|---|---|
| it has a pull request | the pull request's files |
| no pull request, not landed | `base_sha` to `head_sha`, else base to branch |
| no pull request, landed | `landed_base_sha` to `landed_sha`, else each of `landed_shas` |
| none of these can be read | the commits as links, and why: you can't read this, nobody recorded this, no files, or the read failed, with Try again |

A pass draws its parts in place of one summary: each writer's commit subject and
files, with the code grouped the same way. A writer the reader may not see is
"a private session" with no files listed and no count.

The page says each fact once and draws no empty section. It has one reply box,
which sends to `writer_conversation_id`. The primary action is the now's own
(CH2) or none; a live change has one only when a target declares its address.
The run page becomes one attempt: it is titled by which one it is, names its
change once as a link, and lists the others with how each went. Every run counts
toward the number, one the reader may not open included.

When the change's own read fails, the page keeps the record, says the rest did
not load with Try again, and offers nothing that acts on it.

Title, summary and task are edited in place. A summary can be taken away; a
title cannot. **Drop** replaces Close and shows
only before landing. It goes through `components/consequential` and lists what it
does: the run it stops, the approval it withdraws, the pull request it closes,
and that it is final and its branch name holds no later change.
It takes a line of why, which stands under the now of a dropped change.
Closing the pull request is a ticked box there. Unticked, the change is dropped
all the same and the pull request stays open. A merge that arrives after a Drop
reads as landed.

## CH13. Where a change is found

- **`chg-N` anywhere** is a pill with the track, and alone on its line a card.
  Every change pill, chip, header and list join reads through `useQueryNoThrow`
  or the store and draws the plain id when it has no answer.
- **The list is `/changes`**, grouped by how near each change is to live: needs
  attention (a failure, a person's turn, a run nothing will wake), going live,
  landing (in the order they land, each with its turn), in check, in work,
  parked, shipped, closed. Parked holds a run put on hold on purpose and work
  nobody touched for three days; it and Closed open folded.
  Mine, repository and task filter it. Shipped and
  closed page back through the records by `landed_at` and `closed_at`. Where a
  change stands decides its group, so the page itself reads each repository's
  pull requests and `codeChanges.standing`: each open change's newest run, how
  far each landing of the last week got and the sessions each came from, whether or not its row is drawn. That
  is a query of its own because every window holds `list`, which no run's report
  may wake. A row names the session it came from, which opens it, in place of its
  branch. A row
  whose read is out says so and claims nothing, and "none" waits for every read.
  A landing over a week old reads as on main whatever its own deploy did, since
  every deploy after it carried it. The filters are remembered for each
  workspace. The Deploys page's Shipping column, the task's changes and the session's changes
  are the same rows filtered.
- **The page also says where the code runs.** A strip over the list has one tile
  for each deploy target, or for each project in a personal workspace
  (`lib/changes/targetStrip.ts`), by repository then name, so no tile moves.
  Internal targets (deploys.md DP10) share one tile at the end, where a failed
  one speaks for the rest. It
  says how old what runs there is, how many commits go out and how long that
  has left, and how many wait. Pressing a tile dims every change that does not
  go there (`target=` in the address). A change not yet on main has no known
  target, so it dims too. Nothing in the page acts on a change or a target: a
  tile's arrow opens the target's own page, where Roll back, Pause and Deploy
  are (deploys.md DP12). The strip stands with no change to list, or
  none readable, since it is the one way to those pages. `/deploys` with nothing named goes to `/changes`.
- **Track is the second view of the same rows** (`view=track`, remembered for
  the viewer): a column each for work, check, land and going live, and the
  targets at the end (`lib/changes/trackColumns.ts`). What needs someone leads
  its column. It is made from the list's own groups, so the two never disagree.
- **A run's signs of life are part of where its change stands**
  (`lib/changes/stand.ts`, `packages/shared/changeLifecycle/signs.ts`). The list,
  Track and the hover card say "stalled", "account limit", "on hold", "landing",
  "in line", "asks you" or `asks <name>` from the same reading the Deploys page's
  Shipping column makes (`lib/deploys/status.ts`), and the card says why and what
  comes next. A row that waits for a decision links it, and lets go once it is
  answered here, before the run's next reading. With no reading at all, a change keeps what its facts say. The time
  to live comes from what like changes took (deploys.md DP22).
- **The daily edition moves to `/edition`** and reads "Daily edition" in the
  sidebar, palette, tab title and shortcuts. Its `changes` team feature gates
  only the edition. `/changes` with `d`, `w`, `risk` or `story` in the address
  forwards to `/edition` with them. A story links the changes it covers.
- **Records and derived rows are one list.** A derived row joins its record by
  pull request number or landed sha whatever the record's state, and by branch
  or checkout only while the record is open. One more: the worktree a finished
  change left behind, with nothing uncommitted and its head where the change was
  frozen, stays that change's row. A pass is its shared checkout and the branch
  its run froze it onto. A change that ended over a week ago leaves the board,
  and its pull request stays on it while GitHub has it open.
  `lib/changes/joinRecords.ts` does this.
- **A list answer also says what has gone.** The store drops a change it holds
  when an answer that would carry it does not (`lib/changes/listAnswer.ts`).
  An answer of fewer than 100 recent rows (`RECENT_CHANGES_READ`) is the whole
  workspace, so whatever it leaves out has gone. Ended changes older than a full
  answer are checked against the finished pages; one of those that left the
  workspace goes at the six-hour check (`RECHECK_MS`).
  What a page read of a change's runs, card and reach counts in a list only
  while that read is live.
- **Whatever says where a change stands opens the change** when there is a
  record: the inbox ship chip, the session header's Ship panel, board rows,
  shipping cards, the palette, and gate, stop, live and deploy notifications on
  the web and the phone. The pull request, run and deploy are reached from
  inside it. An attempt's link opens the run.
- **The task page lists its changes** as rows, newest first. They replace
  `FlowContext`, `TaskRunPanel`, `TaskLineChip`, `TaskLineStory` and the verdict,
  files and pull request parts of `TaskEvidence`, which stay only on a task that
  has no change. A run stands behind a row only when its change is listed: a live
  one whose change is not keeps the flow view, and an ended one is listed under
  the rows. While the list is read, a run that names a change holds one row's
  place. A carrier's page is headed by its change and folds its own record as
  "Task ct-N", open from the start when a person had commented on it.
- **A commit finds its change** by the shas its change landed as. One the list
  does not hold is asked for (`codeChanges.landedAs`), and only an answer lets a
  page say a commit is not in a change.
- **Search** finds a change by title, id, branch and pull request number, and
  by the id and title of the task that carried its run; the row shows which of
  them matched when the title does not. That task is no hit of its own while the
  window can find its change, and stays one when it cannot. A row reads nothing
  by itself: it draws the track only while some reader keeps that change's read
  live, and otherwise says how the change ended (on main, reverted, dropped)
  with one glyph, or nothing for an open one.
- **The CLI** has `cast change ls | show | create | link | edit | drop | note`,
  and every verb that took a task to find a run also takes a change.
- **The phone** has its own list, screen, pill and link route. They read through
  the web's hooks and rules (`useChangeList`, `useChangeReference`,
  `useChangeAct`, `lib/changes/page.ts`), so a change has the same word, action
  and order on both. The words a stage is read out by, and how a word opens a
  line, are `packages/shared/changeLifecycle/words.ts`.

Someone shown the task page and the change page for two seconds each can say
which is which. That is the acceptance test for both.

## CH14. Who can read it

**Rule 14. A change's readers are set when it is made and never move**: the
workspace of the task the person named, else the session's, else the folder's
rule. Reading is one equality on that key, for the owner as for anyone. Its runs,
notes, findings, cards and signals carry the same key; a card is also read by the
people it asks. A run's log is private when the change is, and what its station
sessions said is as private as the session that started it, or as the task's own
sessions, whether or not the run has a change (`createRunCore` in
`workflow_runs.ts` locks the log as it is made, and every station copies it): the
change shows how each station ended and not its words. A run started on the web in a
person's own session logs there: that session stays as its person has it, and the
stations copy it. A link to something private is an id that names nothing, so the
page can say that there is one.

`canReadChange` is the only place a change's workspace is compared to show it. So:

- Sharing a session, moving a folder or linking a task opens no change, and hiding
  them closes none. A change made from a private session is private for good. To
  have a record the team reads, ship with `--task ct-N` for a task the team reads,
  or from a shared session.
- Hiding a session or its task leaves the team changes it already made with the
  team, and what a live run says next goes there too. The hide confirm lists them,
  and dropping them stops it.
- Someone who leaves a team loses its changes, their own included.

**Rule 15. Only a named act crosses.** When the session or its bound task has
other readers than the change would, the start is refused once. It says who would
read what, and asks for `--task ct-N`, `--change chg-N` or `--task none`.

A change is made with its session's readers, a shared checkout's pass included, so
what differs is the task the session is bound to (`crossing` in
`lib/codeChangeWrite.ts`). It is refused where a change would be made: a session
that already has its open change is not asked again. A bound task the caller may
not read is left out without a word of it.

A named change the caller may not read is "not found". A refusal over a branch
another change has names that change only to who may read it, and else says only
that it is taken: one branch has one change across every workspace (rule 4), so a
private change holds its branch for everyone.

Every linked row is judged by its own rule on read, so a private session behind
a team change shows as "a private session". A run the reader may not see says only
whether it is still going (CH2). A run's own row says its task's id, title and
origin only to a reader of that task (`toldOfTask`), and so do a deploy, on its carries
and its commits alike, the fixes a project has waiting, a deploy target's queue and the
Shipping column, whose readers are the deploy's or the run's (`readersMayRead`). The public link counts a
private run for nobody: its stage is read only from runs in the change's own
workspace, and its deploy targets only where the owner may read them.

Anyone can name any repository on a change of their own, and learns nothing by it.
A change follows a pull request, and says that one it cannot show exists, only
when it is in that team or its owner can read it (`changeMayFollow`). A deploy
target it cannot show is said to exist only when its owner can read it. To anyone
else both read as none.

A public share (`/share/change/<token>`) shows the title, summary, stages and
times, and no session, machine, path, branch or person. Its confirm shows the
exact title and summary that will be visible, and the link keeps those
(`shared_words`): words the change is given later stay off it until a person
confirms them, by sharing the token it has again. Only a title or a summary said
of the change itself, by a person or its writer, is ever offered. One that came
from a task, a pull request, its files or its branch reads "A code change", with
no summary.

## CH15. Rolling it out

Each stage starts when its entry holds and can be undone by the means named.

| Stage | What ships | Entry | Undo |
|---|---|---|---|
| 1. Server | The tables, the rules and the new arguments, with minting off. Every run works as before changes. | `changeRules.test.ts` and the older run, approval and task suites pass | `deploy.sh` |
| 2. Clients | Web and phone read changes, the page, the list, `/edition`. | stage 1 live | revert the web commit; republish the phone update |
| 3. CLI | The release that knows changes. It gets none yet and ships as before. `CHANGE_MIN_CLI` is set to it. | stage 2 live | the previous CLI release |
| 4. Minting | `change_minting` on, a repository at a time: codecast's own first. | every device that ran a flow on that repository in the last 14 days reports `CHANGE_MIN_CLI` or newer, and Union's own flow files ask again when a Ship does not cover the commit | `change_minting` off: no record is made, and the ones already made finish by the rules |
| 5. Enforcement | `change_enforce` on: Land refuses a head no review covers. Then the switch is deleted. | a week in which every `would refuse` line was right | `change_enforce` off |

- A machine left behind at stage 4 ships as before, with no `chg-N`. If its branch
  already has a change, its run is stopped at its first report and told to run
  `cast update`.
- Older work gets no record. Tasks, runs and pull requests from before stage 4
  have no `chg-N`, and there is no backfill.
- Once stage 4 is on, the server is never rolled back below the version that
  accepts `change_id`. When a switch is not enough, push the fix and run
  `packages/convex/deploy.sh` from a tree holding origin/main.

Platform staff turn a switch with `cast change switch minting on` (or `enforce`,
or `off`), which holds for every team from the next start on, with no deploy.
`--repo owner/name` records changes in that repository alone.

## CH16. Names

Anything two layers share is named here. Convex ids are written `Id<"table">`;
"opt" is optional.

**Tables** (`convex/codeChangesSchema.ts`, spread into `schema.ts` as
`codeChangeTables`)

`code_changes`

| Field | Type |
|---|---|
| `short_id` | string, `chg-N` from `nextShortId(ctx.db, "chg")` |
| `user_id` | `Id<"users">`, the owner |
| `workspace` | string, access key |
| `team_id` | opt `Id<"teams">`, routing |
| `title` | string |
| `title_source` | `"person" \| "writer" \| "pull_request" \| "task" \| "files" \| "branch"` |
| `summary`, `summary_source` | opt string, opt the same union |
| `source` | `"session" \| "branch" \| "pr" \| "checkout" \| "named"` |
| `repository` | opt string, through `normalizeRepository` |
| `branch`, `worktree` | opt string |
| `branch_at` | opt number, when it took its branch (rule 4) |
| `shared_words` | opt `{title, summary}`, what its public link shows (CH14) |
| `checkout_key` | opt string, `<device_id>:<checkout path>`, on a pass |
| `writer_conversation_id`, `asked_by_conversation_id` | opt `Id<"conversations">` |
| `task_id` | opt `Id<"tasks">` |
| `pr_number` | opt number, in `repository` |
| `current_run` | opt `Id<"workflow_runs">`, the one run that ships it (rule 7); never sent to a client |
| `base_sha`, `head_sha` | opt string, as last frozen |
| `head_at` | opt number, GitHub's time for the push that gave the head |
| `landed_at`, `landed_sha`, `landed_base_sha`, `landed_shas` | opt number, string, string, string[] (at most 50) |
| `closed_at`, `closed_by`, `closed_note` | opt number, `Id<"users">`, string: a person's Drop |
| `reverted_at`, `reverted_sha` | opt number, string (the reverting commit) |
| `started_at` | opt number |
| `share_token` | opt string |
| `created_at`, `updated_at` | number |

Indexes: `by_short_id [short_id]`, `by_workspace_updated [workspace, updated_at]`,
`by_workspace_landed [workspace, landed_at, closed_at]`, `by_task [task_id]`,
`by_repository_branch [repository, branch]`,
`by_repository_pr [repository, pr_number]`,
`by_repository_landed [repository, landed_sha]`,
`by_workspace_checkout [workspace, checkout_key]`,
`by_writer [writer_conversation_id]` and `by_share_token [share_token]`. The
branch and pull request indexes name no workspace, since each is one change's
across all of them (rules 4 and 6).

`code_change_writers`: `change_id`, `conversation_id`, `workspace`,
`paths` (string[], at most 200), `path_count`, `commit_subject` (opt),
`created_at`. Indexes `by_change [change_id]`,
`by_conversation [conversation_id, created_at]`.

`commit_reverts`: one row per commit that takes another back: `repository`, the reverting sha, the
reverted sha and `team_id`. Indexes `by_repository_reverts`, `by_repository_sha` and `by_team`.

`change_notes`: `change_id`, `workspace`, `run_id` (opt), `conversation_id` (opt,
the author session), `user_id`, `kind`
(`"review" | "blocker" | "progress" | "note"`), `text`, `created_at`. Index
`by_change [change_id, created_at]`.

**Fields on other tables** (all optional)

| Table | Fields | Indexes |
|---|---|---|
| `workflow_runs` | `change_id`, written at creation or never; `landing_asked_at` (number, rule 9); `review_verdict.note_id` (`Id<"change_notes">`) | `by_change [change_id]`, `by_repository_branch_status [repository, branch, status]`, `by_task_status [task_id, status]` |
| `session_decisions` | `change_id` | `by_change [change_id, status]` |
| `change_approvals` | `change_id` | `by_change_key [change_id, judged_key]` |
| `review_comments` | `change_id` | `by_change [change_id]` |
| `artifacts` | `change_id` | `by_change [change_id]` |
| `deploys` | `carries[].change_id`; `carries[].task_id` becomes optional | |
| `tasks` | `carrier_of` (`Id<"code_changes">`) | `by_carrier_of [carrier_of]` |
| `pull_requests` | `head_repository`, so a fork's branch is never taken for one of ours | |
| `notifications` | `entity_type` accepts `"change"`, with the short id as `entity_id` | |

**Switches** (`system_config` keys, `"on"` or `"off"`, off when absent):
`change_minting`, which may name repositories instead (`owner/name,owner/name`),
and `change_enforce` (CH15). The CLI floor is
`CHANGE_MIN_CLI` in `packages/shared/contracts/codeChange.ts`: the first release
that knows changes, 1.1.857.

**Server functions**

| File (under `convex/`) | Exports |
|---|---|
| `lib/changeGate.ts` | `holderOf`, `waitingOn`, `isCurrent`, `overFor`, `mayLand`, `looseRunRefusal`, `standsForChange`, `landedShas`, `runBehindPull` (the run a merge of a pull request answers for), `awaitedAnswer` |
| `changeMerges.ts`, `lib/mergeAsked.ts` | `mayMerge`, `askMerge`, `takeMergeBack`; `mergeAsked`, which every merge codecast makes on GitHub goes through |
| `lib/shipCover.ts` | whether a Ship covers a commit, and the rebases git must confirm |
| `lib/accessKeys.ts` | `readersMayRead`: whether everyone who reads one key may read a row |
| `lib/codeChangeWrite.ts` | `resolveChange`, `resolveChangeCore`, `makeChange`, `takeBranch`, `setTask`, `editWords`, `setChangeWriters`, `dropByPerson` (closes it, stops its runs, and returns the open pull request for the caller to close) |
| `lib/runChange.ts` | `startOfRun`, `runStarted`, `reportRefusal`, `knowsChanges`, `changeWordsOf`, `graphForRunner` |
| `lib/codeChangePull.ts` | `changeForPull`, `pullOfRun`, `settleOnPull` |
| `lib/changeBranch.ts` | `branchKey`, `branchOfRun`, `pullBranch`, `onBranch`, `repositoryOfRun`, `defaultBranchesOf` |
| `lib/codeChangeDetail.ts` | `changeDetail`, `changesStanding`, `changeReach`, `runsOf`, `slimRun`, `privateRun` |
| `lib/codeChangeText.ts` | `firstWords`, `strongerWords`, `filesTitle`, `firstParagraph` |
| `lib/codeChangeLanded.ts` | `recordChangeLanded`, `recordPushLanded` (a push to the default branch, then its reverts), `recordBranchHead` (a push to any other), `recordLandedWith`, `changesOfLanding`, `recordChangeReverted` |
| `lib/codeChangeRead.ts` | `canReadChange`, `requireChange`, `changeByRef`, `changeOpen`, `isDropped`, `changeReserved`, `changeMayFollow`, `changesOfTask`, `liveRunOfChange`, `changeRow` |
| `lib/runLive.ts` | `runLive`, `liveRunsBy` |
| `lib/changeKey.ts` | `workKey`, `runWorkKey`, `sameWork`, `sameRunWork`, `worksOf`, `rowsOfWork` |
| `lib/changeLock.ts` | `currentRunRefusal`, `branchRunRefusal`, `liveRunRefusal`, `goesOnRefusal`, `changeEnforced` |
| `lib/pressedChange.ts` | `changesOfSession`, `openPressesOf` |
| `lib/taskChanges.ts` | `settleTaskOfChange`, `settleTask`, `settleWorkOf` |
| `lib/runTaskEnd.ts` | `settleRunWork` (every run's end), `settleRunTask`, `runEndStatus` |
| `lib/changeCarrier.ts` | `carrierFor` |
| `lib/changeTasks.ts` | `runsOfTask`, `liveRunsOfTask`, `taskStillOf`, `tasksOfPull`, `shipsAChange` |
| `lib/carriedWork.ts` | `holdsCarried`, `carriedTasks`, `carriedIds` |
| `lib/changeNotes.ts` | `addChangeNote` |
| `lib/runVerdict.ts` | `fileVerdict`: the note of a run's verdict, and the copy of its words on the task |
| `lib/taskOwner.ts`, `lib/taskHistory.ts` | `newestHandoff`; `taskMoves` (what an update records of a move, on both update paths) |
| `lib/runMachine.ts` | `machineToRun`: the machine a run is on or on its way to |
| `lib/runNotes.ts` | `noteOnRun`, `runRefOf`; apart from `lib/changeNotes`, since a task's comment loads the task module and every list of changes loads that one |
| `codeChanges.ts`, queries | `list`, `standing` (where the listed changes stand), `get`, `forTask`, `forConversation`, `finished` (paged: shipped or closed), `landedAs` (the changes a set of commits landed as), `getShared` |
| `codeChanges.ts`, mutations for the CLI | `resolveFromCli`, `updateFromCli`, `linkFromCli`, `dropFromCli`, `noteFromCli`, `replacedFromCli` |
| `codeChanges.ts`, queries for the CLI | `listFromCli`, `getFromCli` |
| `codeChangesSweep.ts` | `repair`, daily in `crons.ts`; `settle`, `stopRun`, `repostApprovals`, `landedWith`, `sayNote`: writes that need the run or task module, which `codeChanges.ts` may not load |

`resolveChangeCore(ctx, userId, args)` takes `{ change?, repository?, branch?,
default_branch?, head_sha?, pr_number?, source, checkout_key?, conversation_id?, asked_by?, task_id?,
task_named?, title?, summary?, project_path?, writers? }` and
returns `{ change_id, short_id, workspace, branch, worktree, task_id, landed,
made }`. `recordChangeLanded(ctx, { repository, sha, at, team_id?, message?,
branch?, pr_number?, run_id?, base_sha?, shas?, into? })` returns the changes it
stamped. `mergeProof` adds `review_required`, `enforce` (the `change_enforce`
switch), `direct: { review, rebases }`, which is not limited to the current
attempt, and `unreviewed`: why a direct landing has no ship verdict to stand on, in
words Land refuses with or prints as what it would refuse, or null.
`changeApprovals.recordPress` takes an optional `change`.

**Routes** (`lib/codeChangeRoutes.ts`, `registerCodeChangeRoutes(http)`), all
POST: `/cli/code-changes/resolve`, `/list`, `/get`, `/update`, `/link`, `/drop`,
`/note`, `/replaced`, each under that prefix. `/cli/changes/mark-deploy` stays the
deploy marker's. `/cli/workflow-runs/create` accepts `change_id` (the short id),
`branch`, `repository`, `pr_number`, `source`, `needs_task` (its flow names a task,
so one with none gets a carrier) and `find`, which is what
`resolve` takes and finds or makes the change in the mutation that makes the run;
`/cli/code-changes/note` accepts `to_owner` and answers `on_task`; `/cli/workflow-runs/list` accepts `change_id`; `/cli/workflow-runs/review-verdict`
accepts `note`. Each run returned by the server carries `change_id`,
`change_short_id` and `change_title`.

**Shared**

- `packages/shared/contracts/codeChange.ts`: `CodeChangeRow` (a list row),
  `CodeChangeDetail` (what `get` returns: the row, `task`, `writers`, `pr`,
  `runs`, `notes`, `findings`, `decision`, `reach`, `commits`, `later`, with each
  row the reader may not see given as `{ private: true }`, and a run as
  `{ private: true, live }`), `SharedCodeChange`, `publicChangeWords`,
  `changeRefOf`, `ChangeSource`,
  `ChangeNoteKind`, `CHANGE_SHORT_ID_PREFIX = "chg"`, `CHANGE_MIN_CLI`,
  `graphForOlderRunner` (a graph in the names an older CLI fills).
- `packages/shared/changeLifecycle/`: `lifecycle.ts` (`changeLifecycle`,
  `ChangeFacts`, `ChangeRunFacts`, `Lifecycle`), exported as
  `@codecast/shared/changeLifecycle`. `ChangeFacts` gains `run`, `reverted`,
  `closed.reason` (`dropped`, or none for a pull request someone closed) and `reach_read: "read" | "loading" | "unreadable" | "none"`,
  which replaces `reach_pending`. `StageState` gains `unknown`.
- `packages/shared/entities`: `EntityType` `"change"`, prefix `chg` (digits
  only), route `/changes`, segments `changes` and `change`; `chg` is reserved
  from mods.

**Web and phone**

- Store: `codeChanges` (the record, its one home whichever query sent it),
  `codeChangeDetails` (what only `codeChanges.get` returns, and the share token,
  by the change's id), `codeChangeStanding` (one `codeChanges.standing` answer to
  a workspace, never persisted), registered in `store/clientSyncRegistry.codeChanges.ts`.
  `lib/changes/record.ts` splits an answer and lays the two back together, and
  `codeChangeInStore` (`lib/changes/inStore.ts`) reads a change from them. Actions
  `updateCodeChange`, `linkCodeChangeTask`, `dropCodeChange`, `shareCodeChange`,
  whose server halves are in `convex/lib/codeChangeDispatch.ts`.
- Hooks (`hooks/useCodeChanges.ts`): `useSyncCodeChanges`, `useCodeChange(ref)`,
  `useCodeChangeLifecycle(ref)`; `useCodeChanges(workspace, repository)` lists
  them, `useMoreCodeChanges` pages back through shipped and closed ones, and
  `useTaskCodeChanges(id)` and `useSessionCodeChanges(id)` read one task's and
  one session's. `useSyncChangeStandings(workspace)` feeds where the listed ones
  stand, and the page that groups them mounts it.
- A Ship press (rule 13): `useShipChoice` says which of the session's open changes
  it is for, and `useShipPress` records it, sends it, and holds the server's
  refusal for the button to show.
- `lib/changes/runFacts.ts`: `runFactsOf(journey, run, viewer)`.
- Pages: `app/changes/page.tsx` (the list, `components/changes/ChangeListPage.tsx`),
  `app/changes/[id]/page.tsx` (`components/changes/ChangeObjectPage.tsx`),
  `app/edition/page.tsx` (the edition's existing `ChangesPage`),
  `app/share/change/[token]/page.tsx`.
- Phone: `app/changes.tsx`, `app/change/[id].tsx`.

**CLI**

- `src/changeCommand.ts` (`cast change`), `src/flowChangeRecord.ts`
  (`resolveFlowChange`), and under `src/workflow/`: `runNames.ts`
  (the name a run's branch, worktree and directory share), `runChange.ts` (what a
  run reads and says about its change), `runCreate.ts` (creating the run with its
  change), `namesTask.ts` (the opt-in),
  `directReview.ts` (Land's own check of the review), `replacedChanges.ts`.
  `cast flow run --change chg-N`,
  `--title`, `--summary`; `cast workflow run --change-id chg-N`, since `--change`
  there already names a file, with the hidden `--change-facts <json>` (branch,
  repository, pull request, source, `needs_task`); `cast flow note`;
  `cast flow review-verdict --note -`; `cast change drop --keep-pr`.
- Variables: `$change_id`, `$change_title`, `$change_summary`; `$task_id` is
  always defined. `$verdict_command` is the line `line/review.md` ends on:
  `cast flow review-verdict` in a run with a change, `cast task verdict`
  in any other, and `$verdict_verb` is that command's name. `$run_ref` is the id
  the run goes by, its change else its task; `$work_ref` the same in prose
  (`task ct-N`, or `change chg-N` with no task); `$work_command` prints it.
- `runSlug` keys on `change_id`, then `task_id`. `cast flow run --json` returns
  `change` beside `task`, which may be null.
- Exit 8 of `cast ship land` is `unreviewed`. Land asks for it only in a run
  with a change, and refuses only while the server says `enforce`.
  `ship.cast` gains the exit
  `unreviewed`, and `change.cast` and `.codecast/flows/change.cast` route
  `land.exit = unreviewed` back to the review.

## CH17. Building it

The steps the rules are built in. Code that waits for a later one says which.

| Step | What it does |
|---|---|
| 1 | These chapters. flows.md FL4 and the shipped flows' edges after a Ship stay as they are (rule 12) |
| 2 | `changeRules.test.ts`: every start and what follows it, and the cases earlier designs got wrong by name. A rule a later step owes is a `test.todo` that names the step |
| 3 | The schema: `current_run`, `landing_asked_at`, no table of past branches |
| 4 | `lib/changeGate.ts`: `holderOf`, `isCurrent`, `mayLand`, `looseRunRefusal` |
| 5 | Making and starting: the change, its carrier and the run in one mutation |
| 6 | Authority: a card keeps the commit it showed, and a Ship covers by rule 12 |
| 7 | Resuming a landed change at the first station after Land (rule 10) |
| 8 | Land asks the last question straight before the push, for each change of a batch, and it marks the run (rule 9) |
| 9 | Readers: rule 15's refusal, and the cards |
| 10 | Pull requests and landings by rules 6 and 20 |
| 11 | Tasks by rule 19, a landing with only its verdict missing in review |
| 12 | The CLI prints the server's refusals as they stand and makes no carrier. It reserves the change first, since the branch and worktree its edits are frozen onto are named for it, and the run takes it in the mutation that makes the run. Every run with a change keeps its own verdict |
| 13 | Web and phone: a press names its change, the Drop confirm closes the pull request, the hide confirm lists the changes that stay. The contracts hold one way a change closes, a Drop |
| 14 | Guards in the test run: nothing rewrites a change's workspace, a run's change or a branch that is set, and only `changeGate.ts` decides a landing |
| 15 | The rollout (CH15) |
| 16 | One more attack on these rules before any deploy |
