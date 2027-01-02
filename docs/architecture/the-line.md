# Flows: stations, gates, evidence, runs

One system for automated work with people in the loop. A role owns a flow
(flows.md FL0). A task moves along its steps through stations. A run is one
passage. A gate in the flow is a decision in the person's queue. Evidence attaches to the task at the
station that produced it. Chains are runs. Sections are numbered so code can
cite them.

## L1. Words

Nine words, each with one meaning and one table behind it.

| Word | Meaning | Table |
|---|---|---|
| scope | what a role owns: projects and plans (scopes-and-feed.md F1) | `org_roles.scope` |
| flow | what a scope's tasks run through: its steps (the workflow), intake, switch and decider; one per owner role; the shipped `line` steps by default (flows.md FL0) | `org_roles.line_workflow_slug`, `workflows` |
| station | a task status. The team's statuses, in order, are the stations | `tasks.status` / `status_id` |
| run | one task's passage through a flow | `workflow_runs` |
| gate | a workflow node where a person decides. A gate IS a decision | `session_decisions` with `workflow_run_id` |
| hold | a pending blocking decision bound to a task keeps it at its station | `session_decisions.task_id` + `station` |
| evidence | what a station produced: pages, images, files, a PR, verification text | `artifacts.task_id`, `tasks.*` |
| stack | a person's ordered set of decisions (decisions-as-documents.md D5) | `decision_stacks` |
| hand | a session a run or a role starts for bounded work | `conversations.org_role_id` |

Nothing else is coined. A chain (agent-definitions.md D5) is a linear workflow
and its run is a run.

## L2. A role owns a flow

`org_roles.line_workflow_slug?: string`, default `line`. Resolution, in order:
a path on disk, the caller's own `workflows` row by slug, a shipped template by
name (`packages/cli/src/workflow/templates.ts`). `cast workflow run` with no
file resolves the caller's role line (the session's `org_role_id` or
`standing_role_id`), else `line`. `cast role line <handle> [--set <slug>]`
reads or writes it; the scope page Settings tab has the same picker. A change
is a scope edit: human only, logged to `org_role_history`, and it wakes the
role.

The shipped line: analyze → implement (worktree, three visits at most) →
verify (the repo's check) → review (independent session, sees only the branch,
title and criteria) → exit. Edges route on the task's own fields, refreshed
after every node: `handoff`, `outcome`, `review_verdict`.

## L3. Stations are statuses

A task's stations are its team's statuses in their configured order (the six
defaults plus any custom ones). A run does not add states to a task: node
start and end move the task through its statuses exactly as a hand would by
`cast task handoff` and `cast task verdict`. The task page draws the stations
as a strip with the current one highlighted; under the current station it
shows the run's live node, the hand working it, the elapsed time, and the
review verdict when one exists.

Handoff (`cast task handoff <ct> --status done|blocked|needs_context
--evidence - [--files a,b] [--pr <url>] [--page <slug|url>]...`) writes
`execution_status`, `verification_evidence`, `files_changed`, attaches the
named pages (L6), posts a `review` comment and moves the task to `in_review`.
Verdict (`cast task verdict <ct> approve|changes|reject --note -`) writes
`review_verdict`; approve closes (a task whose change is not on the default
branch yet stays in review, approved, and closes when that change lands, not
one that only mentions the task; an open pull request linked to it holds
the approve until it closes, though a line run that ships closes its problem
all the same: lib/unlandedChange, lib/taskLanded), changes reopens to `in_progress`, reject
reopens as blocked. A verdict is a recorded fact about the task; who wrote
it never decides whether a close is allowed.

## L4. A gate is a decision

A `hexagon` node pauses the run and asks a person. The ask goes through the
one rail every human question uses: `session_decisions`. Nothing else asks a
person from a run.

Node attributes on a gate:

```
prompt="..."        the question (first line) and the context (the rest); $vars expand
doc="$review.output" markdown body for the decision document (any $var; optional)
category=review      proposed category (decisions-as-documents.md D1 vocabulary; optional)
```

Graph attribute `stack="Launch checklist"` creates one stack per run on the
first gate and appends every later gate to it.

Edges out of a gate are the options: `[A] Approve :: what happens if chosen`.
The key is the bracketed letter, the label follows, the description follows
`::`. An edge without a label is not an option.

`workflow_runs.pauseAtGate({ run_id, node_id, prompt, choices[{key,label,description?,target}], doc_md?, category?, stack? })`:

1. Picks the asker: `spawner_conversation_id` (the session that started the
   run, or the role's standing session, so the ladder and grants apply), else
   `primary_conversation_id`.
2. Calls `askCore` (`sessionDecisions.ts`) with `task` = the bound task's short
   id, `station` = the task's current status, `options` from the choices,
   `context_md` from the prompt, `doc_md`, `category`, `stack`, `blocking:
   true`, and `workflow_run_id` + `gate_node_id` on the row.
3. Stores `gate_decision_id` and `gate_node_id` on the run, sets status
   `paused`, and posts the `__wf: "gate"` message carrying the decision id.
   `gate_prompt` and `gate_choices` stay as a mirror for old readers.

Answering. Every resolve path (the queue, the document page, the transcript
card, `cast decide answer`, a role under a grant, a stack policy) ends in
`finalizeAnswer`. When the row carries `workflow_run_id`, `finalizeAnswer`
patches the run: `gate_response` = the chosen key (or the typed text), status
`running`. The runner's poll (`pollGateResponse`) reads the run as before. A
gate decision is delivered with `deliver: false`: the run consumes the answer;
the asking session is not messaged.

`respondToGate` (the run panel's free text) answers the decision: a message
that starts with a key picks that option; anything else is `answer_text` and
routes the run on its unconditional edge, as today. `respondToGateFromCli` is
the same call.

Withdraw. `workflow_runs.cancel` withdraws the run's open gate decision, and
so does a runner reporting its run completed or failed (a runner stopped by a
signal while it waits at the gate). `withdraw` on a gate decision fails the
run with `fail_reason: "gate withdrawn"`. All go through `settleResolution`,
so ladder roles receive the passive fact and the card's "card waiting" notice
is marked read.

Failure gates. The runner's existing decisions for a reject verdict and for
exhausted retries (`queueTaskDecision`) carry `workflow_run_id` too, so the
run panel and the task page show them as the run's decisions.

## L5. A blocking decision holds its task

A pending, blocking `session_decisions` row with `task_id` and `station` equal
to the task's current status holds the task there. The status mutations in
`tasks.ts` (the CLI update and the board update) apply one rule before any
status change:

- The actor is a session (any conversation: a hand, a role, a plain agent):
  refused. The error names the decision and says how to park on it
  (`heldError`). A handoff and a review verdict are records as well as moves:
  the evidence or the verdict is written, the task stays at its station, and
  the answer names the decision in `held`.
- The actor is a person on the web: allowed. The decision stays open; the
  mutation adds a `note` comment naming the decision it moved past.
- Server internal patches (a run's node start and end, `pauseAtGate`) are not
  status mutations and are not held.

Answering releases the hold because the row is no longer pending. Nothing is
written to the task for a hold; the task page and list derive "held at" from
the open decisions by `by_task`.

## L6. Evidence attaches at the station

`artifacts` gains `task_id?`, `plan_id?`, `station?` and index `by_task`.

- `cast publish --task ct-N` and `--plan pl-N` set them. Without a flag, a
  publish from a session bound to a task (its active task) attaches to that
  task at its current status. `cast task handoff --page <slug|url>` attaches
  an existing page to the task (patches `task_id` and `station`).
- A decision option may carry a page: `session_decisions.options[i].page_slug`.
  `cast decide --option-page n=file.html` publishes the file (the same path
  `--report` uses) and sets it; the JSON spec accepts `page` per option. The
  document page renders option pages as a comparison row above the option
  list: thumbnail, title, open in a pane, open in full.
- A page a card publishes is closed from its first version: it opens for its
  owner, every signed-in member of the card's team, also when the card's
  session is private, and whoever may read the card. A personal card, or one
  whose team is in doubt, opens it for no team. Asked of the card on every load
  (`artifacts.card_gate`, `convex/lib/cardPages.ts`). `cast decide --public`
  or the page's own sharing panel opens it to anyone with the link, and marks
  it as opened on purpose (`artifacts.opened_on_purpose`). An open page that
  existed before the card closes to the same people when the card is posted
  (`takeCardPages`, `convex/lib/cardPageClose.ts`), unless it was opened on
  purpose, has a password or an email wall, or belongs to another account. An
  edit, or the same question asked again, closes only the pages it adds. The
  asking session is told once which pages closed or could not be closed.
  `cast publish set <page> --team` closes a page by hand
  (`audienceChange`; `set -` takes a list, `--dry-run` changes nothing). A list
  includes decisions readable through direct shares or session ownership
  and leaves open a page another readable decision shows too (`lib/pagesShown.ts`).
  A derived page-to-decision index stores references only; the shared mutation
  writer maintains it and lookup checks the live decision's readability.
  A deployed five-minute cron starts or recovers a one-time automatic legacy
  fill in small, spaced pages, without waiting for a list lookup. A tick during
  a running fill creates no second continuation; after completion it only reads
  the marker. Lists change nothing until its final page marks completion and
  tell the caller to retry later, not to close pages individually. No production
  admin key or manual backfill is needed. Once complete, lookups read only indexed
  references to the requested own pages; unrelated decisions cannot block a list.
  A per-page lookup bound gives the same generic refusal as an unreadable or stale
  reference from any workspace. Such a reference, or an incomplete preflight, leaves
  every page unchanged with that refusal. The closing transaction checks
  every current reference against its proposed gate, including late filings.
  Named single-page closes are unchanged. The closing mutation checks the
  limit again, so a late filing can hold a later page after earlier ones
  closed; each row reports its actual outcome. Failed reads are never
  treated as uncertain writes or given public-reopening advice. Pages already
  closed before the run keep that status, including on retries, and are not
  candidates for recovery advice. Older CLIs omit the list
  flag and keep their old behavior until the CLI release installs it.
  A file published again updates its closed page only from the session that
  filed it; another session's card gets a page of its own (`pageToUpdate`),
  and another session's plain publish a new page that starts closed
  (`startsClosed`). Lists, the Threads inbox and tools name a closed page only
  to the people it opens for (`mayNamePage`), and a card's reader sessions open
  it with a key of the card's that ends with the last reader's verdict, and
  after two hours at the latest (`readerKeyAdmits`).
- `tasks.evidence({ task_id })` returns one object the task page and `cast
  task show` render: pages by station (with thumbnail urls), images from bound sessions (`conversation_images`),
  `files_changed`, `verification_evidence`, the PR, `review_verdict`.
- Images from `cast image` have no row and attach through the message that
  carries them; a bound session's images are the task's images.

## L7. Chains are runs

`cast exec --chain <name>` and `cast agent run <name>` compile the chain into a
linear workflow (slug `chain-<name>`, one `box` node per step with the step's
prompt template, `definition=` the step's agent), upsert it, create a run with
`createFromCli` (bound with `--task` or `--plan` when given; spawner = the
current session), report each step with `updateProgress` (the step's output
head as `result_preview`), and complete or fail the run. `cast exec -j N`
records one run with a `component` fanout node and one node per input. Step
output still prints to stdout and to `--json` as before. A chain run therefore
shows on `/routines`, on the task page and in the scope feed like any run.

## L8. Runs belong to the workspace

`workflow_runs` gains `workspace` (the ACCESS key, written by
`computeWorkspaceKey` at `create`, `createFromCli` and `ingestSnapshot`) and
`team_id` (routing). Reads go through the data context: a teammate who can
read the task can read its run. `workflow_runs.listRuns({ team_id?, task_id?,
plan_id?, status? })` is the one list for the web feeder, the scope feed and
the task page. Existing rows are backfilled from their owner (personal key).

Node fidelity. `definition`, `reviewer`, `timeout` and `temperature` are
persisted on `workflows.nodes` (schema, `workflows.upsert`, the CLI push) so a
run the daemon executes from the stored graph matches a local run.

A run may write to its session after the brief: one out of usage goes on as the
other agent, one that ends without a verdict or handoff is asked for it once,
and one whose process died is woken. `one_brief=true` on a station turns all
three off, for a reviewer whose verdict counts only when nothing reached it
after its brief. The server marks the session it starts, so account recovery
and the revive after a crash send it no "continue" either. A session that stops
on a limit or a dropped connection therefore never resumes by itself: after
five minutes the station takes the outcome it had already left, else fails with
the reason, and the flow can start another. A gate cannot name such a station
as its asker or answerer, since it writes to both. What still gets through is a
person's Continue on that one session, and a message somebody sends it.

## L9. The sweep starts the line

The sweep's cron is off since 2026-10-02 (`crons.ts` keeps a note on how to
turn it back on); runs start through `cast workflow run`. When registered,
`orgLine.sweep` runs every two minutes. For each active role with trust
`direct`: every task in its scope that is assigned to `agent:<handle>`, has
status `open`, is not blocked and has no `workflow_run_id` gets a run when
`counters.hands < caps.hands_per_day`. The run is created as the role's host
user, with the role's `project_path`, spawner = the role's standing
conversation, and a `daemon_commands` `run_workflow` row for the host's daemon.
The sweep bumps `counters.hands`, comments once on the task, and skips paused
roles. It is idempotent: a task with a run is never started twice.

A person clearing a task's block (the board's `webUpdate`, the inbox's Needs
Attention retry) is the retry: when the bound run has failed or completed,
the task lets go of `workflow_run_id`, and the next sweep starts a fresh run.
A live run stays bound.

The sweep and `cast workflow run` create runs through one core
(`workflow_runs.createRunCore`): the run row, the task patched to
`in_progress` with its `workflow_run_id`, the primary conversation and its
started message. The run's access key comes from the task's own `workspace`
(L8), so a task private to its owner inside a team keeps a private run.

The run's workflow is the host's `workflows` row with the line's slug
(`by_user_slug`). When the host has no such row (the slug names a shipped
template nobody has pushed yet) the run carries `workflow_name` = the slug
and no `workflow_id`, and the daemon command's args carry `workflow_slug`.
`cast workflow run-daemon` builds its graph with `graphForDaemonRun`
(`workflow/daemonGraph.ts`): the stored row's nodes when there are any, else
the shipped template that `run.workflow_name` names, the same lookup `cast
workflow run <name>` uses. `cast role line --set` refuses a slug that is
neither a shipped template nor a pushed workflow, so a run is never parked on
a name nothing can execute. The run's primary session is a hand of the role
(`recordHandStart`): it carries `org_role_id` and is the one that counts
against `caps.hands_per_day`.

## L10. Surfaces

Task page. The station strip (L3) at the top; a held marker on the current
station linking the decision (L5); Decisions: open cards, answered ones
folded; Evidence (L6) grouped by station with page thumbnails; the run panel,
whose gates render the decision card, never their own buttons. The task list
shows a station or run chip.

Run session. The run's primary session is its log, and it draws the run once:
its stations with their state, duration and session, live from the run row,
never one transcript row per node event. Each station's session is the run's
worker, nested under that session and named for its node and task ("Prove ·
ct-42"); it stays out of the inbox's top level. A station that declared done
is retired once the run takes its answer. One that ended on a question stays
up, and the run's failure path names it in the task's blocker comment, which
is what reaches a person. A merge the line could not make is a blocker on the
task too, naming the branch still to land.

Decision page. Gate decisions show a run chip (workflow, node) and the node's
inputs in the body; option pages render side by side (L6). The transcript
card and the stepper carry `kind`, `form`, `body_md`, `cost`, `risk`,
`evidence`, `category` and `page_slug`, and render the right controls or link
to the page.

Queue and stacks. Gate decisions are ordinary cards with a run chip.
`/decisions/stacks` lists stacks (open and done, progress, due). A stack
policy gains `due_at`; `cast stack policy --due <when>`; the queue shows due
on the group header and sorts overdue first.

Scope page. A Line tab: one column per station, task cards with the run's
current node, the hand's state stripe, a held marker and an evidence count.
Settings: the line picker (L2). The feed renders `run` rows. The Decisions tab
lists stacks and the role's ladder rows.

Routines. `/routines` gains a Runs tab across workflows (L8) with status,
task, current node and gate; its gate panel renders the decision card. One
Workflows entry in the sidebar and the user menu, pointing at `/routines`,
with a Dynamic tab that hosts the `/workflows` dashboard.

CLI. `cast task show` prints decisions (id, status, station), runs (status,
node, gate) and evidence. `cast workflow runs [--task|--plan]`. `cast org feed`
prints run rows. `cast stack remove ds-N sd-N`, `cast stack reorder ds-N
sd-a,sd-b`, `cast decide ls --mine`. `cast decide edit` accepts every ask
field.

## L11. Limits

Hands started by a run are unattended principals. Each reads its work first,
then how to work (`unattendedGuidance`, `packages/shared/contracts/unattended.ts`,
FL12 in flows.md), which says only what is true of every unattended session:
which step started it and that nobody is watching, the standard the work is
held to (grounded in the record, fixed at the cause, simple, proven where
people meet it, iterated until a round finds nothing), that the run reads the
outcome from the command the brief ends with (a pin when it names none), and
that a decision which is a person's goes through `cast decide`, which pins the
holder to a person. What one
station may do, such as committing and pushing its branch, is in that
station's own prompt. A hand that settles with no message and no result
never ran a turn, and one that shows no work for a while is killed (no
transcript growth and no working status for 30 minutes, stretched up to four
times on a loaded machine; time parked on a limit or a task's wait does not
count, and a hand waiting on its own background work, holding a dormant pin,
or under a daemon gone dark is not quiet), as is one that reaches its node's
`timeout`, else four hours (`handWatch.ts`): either
fails its station, routes only on an edge that asks about the outcome, and
otherwise returns the task to open with a comment. Two implement cycles, then the task goes
to `in_review` blocked with a decision to the person (L4, failure gates).

A hand's row can read `done` with its process dead, so a hand that is down has
answered only if it pinned its outcome, handed off or recorded its verdict
(`handRow.ts leftOutcome`). Any other is woken once in its own conversation.
One that has not come back 20 minutes after the wake landed, or that died again
soon after each of three wakes, is stopped, and its
station fails on the same edge as above once its machine reports the process
gone, so what that edge starts never works beside it. A hand asleep, still
starting, or on a machine that has not taken the wake is waited for. Every other
way a hand's station fails (an error it does not come back from, no handoff, no
turn run, a time limit inside a fan-out) requires the same proof before the live
run follows its failure edge. A separate resume keeps its existing rules. Without proof
in 20 minutes the run ends there and says so, taking no edge. An offline machine
is no proof: for one that will never be back, a person stops the session with
`cast kill` and resumes the run.
A server from before stops were recorded gives no such answer: there the run
goes on once its kill was taken and the session reads not live, and a dead hand
that was not waiting is left for its watchdog rather than woken.

Every stop is recorded on the session with who made it (`conversations.stop_record`,
`convex/lib/seatKill.ts`). A hand somebody stopped before it answered sets
`<station>.stopped_by` to their name and routes only on an edge whose condition
names `stopped_by` (`drive -> told [condition="drive.stopped_by"]`). An edge
that asks only about the outcome does not take it, nor does `retry_target`:
without one the run ends there, saying who. The same holds for a branch of a
fan-out: its fan-in routes only on an edge naming `stopped_by`.

## L12. The merge step

Since 2026-10-07 the shipped line has no merge node: with no ship command its
ship station runs Ship (docs/architecture/ship.md), which opens the pull
request. A line's change merges in either of two ways: the profile sets
`[line.merge] auto`, or the role that owns the line holds the merge grant
described below (`line_merge` on, a live merge authority, room in its daily
limit). Under the grant the ship session merges through `cast line merge`,
which checks the allowance again and counts the merge. It runs none of the
default branch's before-merge steps (`[[ship.deploy]] stage = "before_push"`),
so it refuses a change one of them covers and names the change flow instead. A Ship pressed on the
pull request's page also merges.

Written 2026-10-02. A line may end in a merge to the default branch, and it
is off unless a person turns it on for that line.

Two facts allow a merge, both a person's: the role's `merge` authority grant
(org-hire.md H4: kind `write`, id `merge`, a `per_day` limit; the one the
Release Captain template carries) and the line's own switch,
`org_roles.line_merge`. `cast role line @role --merge on [--per-day N]` and
the Workflow section of the role page flip the switch; turning it on with no
grant held needs the limit, which writes the grant through the one authority
path (ninety days) in the same act. Human only, logged like the line.

A run no role is behind (a flow a person's session started, `cast flow run
change`) merges on a person's word instead, which counts against no role's
limit (`orgLineMerge.personAuthorized`). A card counts when it is a gate card
(it names a run) that offered Ship, so a failure gate's "Reopen" says nothing
about shipping. A person's verdict is an answer or a dismissal a user gave; a
withdrawal names nobody. The cards are read off the task's index by status,
newest first (`session_decisions.by_task`), with the run's own
`gate_decision_id`. In order:

- A card of this run still waiting refuses the merge.
- This run's own decided card decides, whoever answered it: a person's Ship
  authorizes, and a role's or a policy's Ship, Revise, Drop or a dismissal
  refuses.
- Otherwise the task's newest person verdict on another run's card decides.
  Ship carries to a rerun, so a task shipped at its card lands without asking
  again; anything else refuses until a person answers Ship on a later card. A
  Ship covers the task, not a commit: only a newer verdict revokes it.
- Otherwise the run merges only when its own graph cleared it to land: its
  Merge station (`cast flow merge`) asked `/cli/workflow-runs/clear`
  (`orgLineMerge.clearForMerge`), which stamps `workflow_runs.merge_cleared`
  (when, the station, its words, the runner's account, the attempt). Only the
  run's own runner account may write it, while the run is running, from the
  station it stands at, and only when the graph the run executes (its
  `workflows` row, the composed graph the runner pushed at start) names that
  station `command` (shape parallelogram), the runner reported no session on
  it, and the run is not waiting on its change's session. So no agent station
  clears its own change, the fix stations that hand work back to that session
  included. The server must also hold the change's proof from this attempt.
  The first part is a green CI verdict on the head being merged (the stamp
  names it, `head_sha`). `cast flow ci --run --node` records that verdict from
  its own running script station (`orgLineMerge.recordCiVerdict`,
  `workflow_runs.ci_verdict`). The second part is the reviewer's ship on that
  same head. The reviewer's session records it with `cast flow review-verdict`
  (`orgLineMerge.recordReviewVerdict`, `review_verdict`), naming only itself:
  the server finds the running run, and the type agent node marked `reviewer`
  that ran in this attempt, whose reported session is exactly that session.
  A review of head R also covers each head a chain of recorded rebases leads
  to from it, R to X, then X to Y (`recordStationRebase`, `station_rebases`).
  The run's script station running at the time records each link: Merge
  before a retest, or the PR station waiting for main. The server cannot tell
  a rebase from any other commit, so the Merge station re-derives every link
  before it trusts it (`workflow/rebaseRecord.ts`). Both stations need an
  edge path to the clearing station. When the CI verdict or the stamp says the
  change edits CI's own config (`ci_changed`), a person must also have
  answered Ship on one of this run's own cards in this attempt.

  What this protects against is a confused or mistaken agent and stale state:
  - a flow that writes its own ci.json and review.json;
  - a head pushed after the review;
  - a verdict from an earlier attempt;
  - a subject session posting a verdict as if it were the reviewer.

  It is not a defence against a process that holds the owner's token. Such a
  process can post any verdict as the runner, or as the reviewer's session id,
  and it can push the default branch directly anyway. The stamp holds only in
  the attempt it was
  written in (`visits_reset_at`, else `created_at`), and every way a run is
  moved back drops it: `resumeRunAt` (resume, queued resume, reask, the trial's
  resumes), `landAgainCore` and a trial rebuild. The person who started the run
  (`workflow_runs.user_id`) then authorizes it; an agent account is no person.

The record says whose word it was and why (`workflow_runs.merge.authorized`:
"ship on card sd-N", "ship on earlier run's card sd-N", "cleared by the run's
own graph at <station> (<its words>), started by X"), and the task's comment
says the same. Every refusal ends "so nothing authorizes the merge", which a
flow may read to ask at the card. A trial project's run never merges, whoever
said Ship.

The shipped line gains a `merge` node after an approving review:
`review -> merge [approve]`, `merge -> exit`. It is a script node, `cast line
merge --run $run_id --branch $branch --into $default_branch --cwd
$project_path` (the runner now sets `$run_id`). The step asks the server
first (`orgLineMerge.check`: the switch, the grant and its expiry, today's
count against the limit), then lands the branch: with a pull request named in
the handoff's evidence, `gh pr merge --squash --match-head-commit <head>` once
every check is green and the PR is open and mergeable, recording the PR's
merge commit only once origin's default branch holds it; without one, a fast forward push onto the
default branch. A default branch GitHub protects, or one whose protection
cannot be read, is never pushed to: the branch's open pull request merges on
the same terms, and with none the step opens one and leaves the merge until
its checks have run (an old onefix graph pushed past Union's required checks
and turned main red, ct-95361). A branch the default branch has moved past lands its own
commits replayed on top (authors, messages and session trailers kept, merges
of the default branch into it dropped), but only when the default branch
changed none of the files the branch touches since they parted and the replay
comes out as the two merged; a branch whose files the default branch also
changed is left, to be built again on it. A push that loses a race with
another push to the default branch reads it again, up to three times. Then it
records the merge (`orgLineMerge.record`): the role's `counters.merges` for
today, `workflow_runs.merge` (sha, branch, target, PR), a `review` comment on
the task as the role, and one line into the role's standing session so the
role reports the merge to the person it reports to in its own words. Every
refusal (off, no grant, limit reached, red checks, files in common with the
default branch) prints one line saying the merge is left to a person and
exits 0: an approved task whose merge waits for a person is not a failed run.
Its run still ends through its landing steps (the Line pages read it as
approved, not merged), but the task stays in review rather than done, and the
watch a graph's watch station started is cleared, since nothing is live to
watch (workflow_runs.runEndStatus). `cast workflow resume <task> --at merge`
picks it up again at its merge station, now or with `--queue` when its
machine has a free slot, once what stopped the merge is gone.
