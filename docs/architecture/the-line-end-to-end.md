# The line, end to end: from a signal in the world to a shipped, watched change

`the-line.md` defines how one task moves along a role's line: stations, gates,
holds, evidence, runs. This document extends the line in both directions so
that every change we make, to code or to a prompt, follows one graph:

```
sense → attach → ground → admit → [plan] → prove → build → verify
      → eval → review → card → decide gate → ship → watch → learn
```

![The line end to end: finders write through signals.ingest into causes, lineGround.sweep grounds them, cast workflow run starts one line.cast run (ground through card), the card becomes a decide gate the person answers, Ship lands the change and watches the cause, and a Revise or Drop note becomes a lesson signal](../diagrams/the-line-end-to-end.svg)

The front half turns what the world tells us (errors, eval drift, judge
findings, people's complaints, our own corrections) into a small number of
causes, each tied to a goal. The back half turns a cause into one change with
proof, and asks a person one question about it. Nothing here adds a third
engine, a second decision rail or a second evidence model: every stage is a
node in the DOT engine (`packages/cli/src/workflow/`), every question is a
`session_decisions` row, every artifact attaches to the task. Sections are
numbered LE1 onward so code can cite them.

## LE1. Principles

1. **Code decides what code can check.** Git, checks, eval verdicts, dedupe by
   fingerprint, admission and routing are deterministic. A model is asked only
   what needs judgment, one decision per call.
2. **Atomic nodes.** A node does one thing, reads a declared input, writes a
   declared output, and can be replayed on its own. A prompt that makes two
   decisions is two nodes.
3. **The person is the drum.** Work is admitted at the rate decisions are
   answered. More agent throughput than that only adds waiting and rubber
   stamping.
4. **One cause, one run.** Signals attach to a cause. A cause has at most one
   live run. Siblings are visible to it.
5. **Proof before the fix.** A change starts by showing the miss: a failing
   test, or an eval that fails on the base. It ends by showing the same check
   passing, with examples.
6. **One card shape.** Code fixes, prompt changes, UX changes and escalations
   end in the same change card (LE10). The PR is evidence on the card, not the
   review unit.
7. **A click is a wire.** Answering a gate resumes the run that asked. No
   decision travels as text through a session, a comment or a regex.
8. **Fix behavior in the prompt.** A prompt miss is fixed by rewriting the
   instruction that causes it, proven by evals (LE8), never by a filter.
9. **Every stage shows its state.** A stage that is paused, starved or failing
   says so, and since when, on the line page (LE13).

## LE2. Words

The line's nine words (the-line.md L1) stand. This document adds four.

| Word | Meaning | Home |
|---|---|---|
| signal | one observation from the world, typed at its source | `signals` |
| cause | a task that signals attach to; the unit of work on the line | `tasks` with `cause` fields |
| card | the fixed-shape summary of one change and its proof (LE10) | `shared/contracts/changeCard.ts`, published page on the task |
| watch | the period after ship when the cause's signals are counted again | `tasks.watch_until` |

## LE3. Sense: signals are typed at the source

A finder is anything that observes the world: Sentry, PostHog, the eval
nightly, AgentWatch judges, session insights, cast-lessons, org health, issue
sync, a person typing `cast signal add`. Every finder writes through one door,
`signals.ingest` (CLI `cast signal add`), and types what it saw itself. Nothing
classifies free text afterwards.

```
signals {
  workspace, team_id                 access and routing, as tasks (CLAUDE.md)
  source        "sentry" | "posthog" | "evals" | "agentwatch" | "insight" | "lesson"
                | "org_health" | "issue" | "person" | string
  kind          "bug" | "regression" | "prompt_miss" | "ux" | "cohesion" | "request"
  fingerprint   stable key the finder computes (error group, eval surface+check,
                cluster id); the dedupe key
  title         one line, the finder's words
  detail_md     the observation, bounded
  evidence_url  where a person can see it
  subject       optional: the file, surface, prompt id or route it concerns; from a
                finder that judges behavior, the id of the expectation it
                breaks (`ex-<project>-<n>`, the-line-model.md LM5)
  goal_hint     optional: the initiative metric key the finder believes it threatens
  observed_at, created_at
  task_id       the cause it attached to (LE4); absent while held
  project_id    the cause's project, else the one it was filed for (LP1)
  filed_for_project_id  set when the finder filed it for a project other
                than its cause's (LE4)
  attach        "fingerprint" | "judge" | "new" | "person" | "held"
}
```

A finder is a trigger or a cron that calls the door. It is not a node on the
line: the line starts at attach.

## LE4. Attach: one cause per problem

`signals.ingest` attaches in order and records how:

1. **Fingerprint.** An open cause in the workspace already holding a signal
   with the same `fingerprint` takes it, in whatever project it sits.
   Deterministic. One key is one problem even when a finder files it for a
   different project later (a cluster whose top expectation moves): the cause
   stays where it is, and the signal records `filed_for_project_id` so the
   trace can say it was filed for another project.
2. **Judge.** Otherwise the five closest open causes (text match on title and
   subject) go to one small call: "same cause as one of these, or none?". It
   answers with a task id, `none`, or `unsure`. `unsure` is `none`.
3. **New, only by an explicit step.** Otherwise a new cause opens only when
   something decided the signal is work: a person filed it (`person`, which
   includes a cause filed from the line page), the line's learn station filed
   it from a person's card answer (`lesson`, LE12), or a line profile in the
   workspace declares its finder with `opens_causes = true` (line-profile.md
   LP3). The cause is a task with `source: "signal"`,
   `triage_status: "suggested"`, the signal's title, and `cause` fields
   (`signal_count`, `first_seen`, `last_seen`, `fingerprints[]`), and the
   signals held under its key before it opened join it.
4. **Held.** Anything else stays a signal: no task, `attach: "held"`. An
   automated finder (an error tracker, a nightly eval, a cluster judge) can
   report far more than anyone works, so its observations count as evidence
   until a line converts them, and a fingerprint an open cause already holds
   still attaches to it in step 1.

A cause that receives a signal while in `watch` (LE12) reopens.

**A product's issue key (learning-loop.md LL3).** A product that groups its own
findings files each one with `issue: true` (`cast signal add --issue <key>`),
its fingerprint being the issue's key. That key is exactly one problem: the
signal reaches only the cause holding the key (`cause.issue_key`), never
another by the judge, and opens or is held by the rules above otherwise. A
cause that gathered several keys before keys were exact keeps the first issue
to reach it; the others open their own. The product's edits are followed:
`cast signal merge --issue A --into B` stamps `merged_into: B` on A's signals
(so A keeps resolving to B), folds A's open cause into B's (its signals move,
`merged_keys` lists A, and A's cause is dropped as `duplicate_of` B with
`cause.merged_into`), or makes A's cause B's when B has none. `cast signal
split --issue C --from A [--move sg-...]` files C's first signal, which opens
C's cause with `cause.split_from: A` whatever the profiles declare, and the
named signals move there re-keyed to C with `split_from: A`. A finding also
carries its `judge`, `judge_version` and `severity`.

## LE5. Ground: every cause names the goal it serves

`cast goals --brief` renders the workspace's goals as one compact document:
active initiatives with their metrics (target, latest scoreboard value, when),
each project's charter (goal, success metrics, non-goals, priority), and the
standing principles (the shared set that ships with the CLI, then the files
the project's line profile names, LP5). The ground
node reads the cause's own brief, `cast goals --brief --task <ct>` (its
project's when it has one, else its workspace's, never the repo profile's
default project; the same brief `cast task update` checks the goal_ref
against), and the cause with its signals, and writes four fields:

- `goal_ref`: the initiative metric or project goal the cause threatens,
  `line` for a change to the line itself, or `none`. A cause with `none`
  parks: admission passes it by, and a run that grounds it so ends at Park
  (`readyWithGoal`, `packages/shared/contracts/goalsBrief.ts`).
- `category`: `code` | `prompt` | `ux` | `infra` | `data` | `line`.
- `risk`: `low` | `review` | `plan`. `plan` means architecture, cross cutting
  design, schema, billing or anything in the protected decision categories:
  the approach is planned and written down before build (LE7).
- `readiness`: `ready` | `needs_context` | `not_actionable`, with one line why.

Priority is computed, not judged: goal priority × severity × signal count,
in `lib/linePriority.ts`.

The line is a goal of its own. Every brief offers `line`, the line's own
health: its three numbers (the-line-model.md LM8) moving the right way and
every station doing its job. Only a change to the line itself (category
`line`, line-map.md LX6) serves it; a product goal never stretches to cover
line plumbing, and line plumbing never parks as serving nothing. It carries no
priority of its own, so it ranks as an unranked goal.

A fresh cause is grounded before admission, so admission can rank it and
spends a hand only on causes worth one. `lineGround.sweep` takes the oldest
open causes with no `readiness` and no run, and makes one model call each over
the cause, its signals and latest comments, and the goals brief of its project
(of its workspace when it names none). The meaning of each field has one home,
`GROUND_FIELDS` in `shared/contracts/goalsBrief.ts`, which the ground node's
prompt carries verbatim. A reply it cannot use (a goal_ref the brief does not
offer, a value outside the vocabulary) leaves the cause `needs_context` with
the reason, for a person; no reply at all leaves it for the next pass.

## LE6. Admit: work starts as the machine has room

`orgLine.sweep` (the-line.md L9) runs every two minutes and admits causes,
highest priority first, while all of these hold:

- the line's start switch is on (`lineStartsOn`, learning-loop.md LL5);
- `counters.hands < caps.hands_per_day`;
- a run slot is free where the role's runs work. The runner is whoever runs
  the role's standing session (`seatPlace`). When online machines of the
  runner offer a checkout of the role's repository (`devices.line_slots`,
  each `{ root, origin, runs }`, declared in the host's
  `~/.codecast/config.json` under `line.checkouts` and sent on the
  heartbeat), the slots are those machines' `runs`, and each run goes to
  the one with the most free slots, in `root` plus the role's folder under
  its repository root, with `runner_device` set. The repository is matched
  by `normalizeGitOrigin` of the origin in the runner's git plane. When no
  machine of the runner reports the role's folder (the machine that held it
  is gone, or the folder is in no checkout with a live session and under no
  project folder's main checkout), the repository is the one the
  role's standing session recorded, else the one the runner's sessions in
  that folder, or in a checkout holding it, recorded; if the recorded root does not contain the folder,
  the run works at the checkout's root (`findLinePool`).
  Otherwise the runner's own machine takes at most `LINE_RUNS_PER_RUNNER`
  (4), counted across every line role that person runs, minus runs on pool
  machines.

A library flow can belong to a repository (`workflows.repository`, named by
the checkout it was last saved from). Its runs then take only machines that
offer that repository, whatever folder the role's session sits in, and work at
the checkout's root unless the role's folder is in the same repository. With
no line machine declared for it anywhere, they run on the runner's own machine
if the role's folder is in that repository. Otherwise they wait and say why: a
role in another repository never starts them on its own machine, and declared
machines that are offline, or signed out of an agent the flow's own stations
start, are waited for. A run that waits uses no place that a problem behind it
could take. A detached start by hand keeps its folder only when that folder is
known to be in the flow's repository. The run records the repository
(`workflow_runs.flow_repository`), so a queued resume goes on where it was
placed, whatever the flow names by then. A flow that takes a branch
(`change` and its variants, segments such as `review`), or whose graph says
`repository="any"`, is shared: a save ties it to no repository, and clears one
an earlier save named. A flow that names none, and any flow outside the
library, follows the role's folder as above.

A run works while it is `pending` or `running` with a task. A run paused at
its card, or running but blocked on a pending decision, uses no machine and
holds no slot. Decisions waiting for an answer never hold back a start: the
line has no limit on open cards, and `caps.cards` limits nothing. One sweep
starts at most `MAX_STARTS_PER_SWEEP` (10) runs, and reads only the
candidates it can start: open ready causes by index, at most `CAUSE_WINDOW`
(200) per scope project, oldest first, ranked within that window. A cause
that waits shows "4 runs working on its machine" on the line page.
`orgLine:explain` runs the same pass dry and says what it would start,
where, and each load it read. A run a role starts outside the sweep takes a
slot the same way (`orgLine.admitRoleRun`): a judge diagnosis
(learning-loop.md LL11) counts against the same slots though it has no task,
and when they are full its finding waits, saying so, for the judge-review
sweep to start it.

Candidates are the role's assigned tasks plus causes (`source: "signal"`,
`readiness: "ready"`, `goal_ref` set, unassigned) it owns. `orgLine.queue`
returns the candidates in admission order with why each waits, and the
machine's `working` and `runs_cap`.

## LE7. Plan (only when `risk = plan`)

An agent writes a short plan to the task (the approach and why it beats the
alternatives, the files, what will be proven red, the size budget) and the run
goes straight on. Nobody approves the plan: the builder holds to it, the
reviewer checks the branch against it, and the person meets the approach once,
inside the finished change at Decide (LE11). A planner the record cannot carry
to an approach pins `blocked` with what is missing, and the run stops (below).

**Stopping instead of asking.** A run asks a person one thing, at its end. A
station that cannot go on never parks a question in anyone's queue: the planner
or builder that hands off `blocked` or `needs_context`, and the reviewer that
rejects, end the run on purpose at a stop exit (`stopped`, `rejected`). The run
fails with `fail_reason` "Stopped: <the station's own words>", the problem goes
back to `open` with those words as a blocker comment, and it stays there until
someone reruns the line. Any other failure (rounds exhausted, a dead session)
ends the same way, with why and no decision (`on_failure=stop` on the graph).

## LE8. Prove, build, verify, eval

**Prove.** Before any fix, the run shows the miss:

- `code` / `ux` / `infra`: a failing test or a reproduction script, committed
  on the branch, its failing output kept as evidence.
- `prompt`: the signals' moments become the misses, each with a judge
  sentence stating the expected behavior, plus a few guards the prompt already
  gets right. The project's prove command (line-profile.md LP4) must exit 0 on
  the base: every miss fails and every guard passes. It writes
  `$run_dir/proven.json`, the **before** set. codecast's runs the freezes
  through `./evals freeze replay` (`scripts/line.ts prove`).

A miss that cannot be reproduced closes the cause as `dissolved` with the
evidence; it is a success, not a failure.

A Prove that ends without its proof (it failed outright, or `prove.json` is
missing or says neither `reproduced: true` nor `false`) has neither shown the
miss nor ruled it out, so the run goes to `unproven` and ends there. The cause
moves back to `open` (a hand that already handed off `blocked` or
`needs_context` leaves it in review) and gets a blocker comment carrying what
Prove tried, or the run's last error when Prove left no output. It is never
built on or dissolved; a person reruns the line once the miss can be shown.

**Build.** One change, in the worktree, within the profile's size budget
(400 changed lines by default). A choice the builder meets on the way is its
own to make from the record, with the reason in its evidence; when the change
cannot be built it hands off `blocked` and the run stops (LE7). Prompt changes
follow the profile's prompting standard (codecast's `docs/prompting.md` by
default).

**Verify.** The profile's check command in the worktree (`cast ws check` by
default). When the builder's rounds run out the run stops and the problem is left open
with what the last check said; nobody is asked.

**Eval.** The profile's eval command picks the surfaces the branch owes,
replays them on the base and on the branch, and writes `$run_dir/reps.json`;
`cast line eval-result` turns the reps into `eval-result.json` and its exit
code is the station's. It passes only when the proven freezes now pass, no
gate fails, nothing crashed, and no surface is `separated: worse`. The result
carries the **after** set and the flipped examples (before reply, after reply,
judge note). A project with no eval command passes the station with a note on
the task.

## LE9. Review: the diff against the intent

A fresh session on a different model family from the builder reads only the
task, the card draft and the diff, and answers four questions, each pass or
fail with a line of reason: does the diff do what the cause needs; does it do
anything else (scope creep); does it reuse what exists instead of adding a
parallel path; does it follow the repository's standards (CLAUDE.md). One
fail is `changes`.

## LE10. The card

Every run ends in one card, whatever the category. The contract lives in
`packages/shared/contracts/changeCard.ts`; one renderer turns it into the HTML
page attached to the task and shown inline in the decision.

```
ChangeCard {
  cause:     { task, title, signals: count, first_seen, sources[] }
  goal:      { ref, name, why }                  from ground
  wrong:     one or two sentences: what is wrong, in the user's terms
  change:    one or two sentences: what behaves differently after this
  proof:     { before: Check[], after: Check[] } red then green
  examples:  [{ input, before, after, note }]    at most three, prompts and UX
  checks:    [{ name, ok, detail }]              verify, eval, review
  diff:      { files, added, removed, pr? }
  risk:      { class, reason }
  recommend: "ship" | "revise" | "drop", one sentence why
  cost:      { tokens, usd, minutes }
}
```

The card is the run's record of the change, not what the person reads. Code
assembles it from what the nodes recorded (proof, checks, diff, cost, and reach
counted from the findings the presenter says the change covers); the only words
it takes from a model are the presenter's `recommend` and `why`, and it refuses
a report that contradicts the facts (Ship over a red check or proof).

## LE11. Decide

Decide is the only time a run asks anything, and it is the last thing the run
does before landing the change. Its person answers, or the lead on the card's
ladder does when the lead starts work on its own: that lead's session answers
the card like any holder (`cast decide answer`), with no grant and whatever its
category, and the session that asked it never does (`answererFor`).

The question comes from a session, not from a form. The presenting station
(`card_write`, named by the gate as `asker=card_write`) reads the base presenter
(`packages/cli/src/workflow/presenter.md`) followed by this line's addendum
(`templates/line/card_write.md`). It runs the product before and after on the
cases behind the problem, builds a page with the decision kit, and posts one
decision with `cast decide`: its own question, its own answers, a short context
and the page. It then pins `question`, `recommend`, `why`, `covers` and `page`.

What the person gets reads like the answer a good session gives to "what was
wrong, what did you do, should we ship it": plain language, and the problem and
the fix shown on real cases. Code (the diff, the files, the checks) sits behind
one fold. The session stays alive, so the person can talk it over in the same
thread before answering.

The `decide` gate adopts that session's pending decision and binds it to the
task and run (the-line.md L4); it is one `session_decisions` row in the
person's one queue (and on the lead's ladder), and the line files no stack of its own. The run routes on
how the answer opens: `Ship` lands the change (LE12), `Drop` closes the problem
with the reason, and any other answer goes back to the builder as the person's
note. The answer patches the run through `finalizeAnswer`; nothing is relayed
by a session.

## LE12. Ship, watch, learn

**Ship.** The profile's ship command lands the change the project's way and
prints one line saying what is true now, which goes on the task. A project
with none runs Ship (`cast ship run --task`, docs/architecture/ship.md): a ship
session opens the pull request and shepherds it, and merges only when the
profile sets `[line.merge] auto` or the line's role holds a merge grant
(the-line.md L12). A prompt surface change records the eval run set as the new baseline.

**Watch.** The cause enters `watch` for the profile's `watch_days` (default 7):
`tasks.watch_until`, starting when the fix went live (`tasks.watch_from`: the
deploy's live time, else the ship). A signal with one of its fingerprints
during watch reopens it with the signal attached when what it saw happened
after `watch_from`; older evidence, and a finding that cannot date what it saw
(a bulk review of a whole history files `happened_after: 0`), joins the cause
and leaves the watch running. A watch that ends quiet closes the cause
as `resolved`. `cast task update --watch-days N` sets the watch (0 ends it);
the hourly `signals.sweepWatches` closes quiet ones as done with a note naming
the quiet window.

**Learn.** A Revise or Drop answer with a note proposes a countermeasure as its
own small signal (`source: "lesson"`, `kind: "cohesion"`): an instruction line,
a lint rule, or a structural test that would have prevented it. The answered
gate is written to the recorded decisions log with its rationale.
Both happen in `lineLearn.ts`, called from the one settle path every answer
takes (`sessionDecisions.settleResolution`); the card gate is the gate node
`decide` (`CARD_GATE_NODE_ID`), and the lesson's fingerprint is
`lesson:<task>:<hash of the note>`.

## LE13. The line page

`/line` shows the whole factory as one horizontal flow, live from the store:

- **Columns** for sense, causes, in build, awaiting you, watching, closed this
  week, with counts and the oldest item's age.
- **Stage state** on every column: running, paused (and since when, and why),
  starved, or failing (last error).
- **Awaiting you** is the card stack itself: each card renders natively with
  its proof strip (red then green), examples and the three answers, keyboard
  first.
- **Throughput** for the week: signals in, causes opened, dissolved, shipped,
  reopened in watch, median time from signal to ship, cost per shipped change.

## LE14. Iterating on the line itself

A line is a versioned workflow: each run records the graph's content hash, so
a change to a node prompt or an edge can be compared by its outcomes (ship
rate, revise rate, reopened in watch, cost). A change to a node prompt is
itself a prompt change and goes through LE8 against freezes of that node's
past inputs.

## LE15. Other systems on the line

AgentWatch (union-mobile) becomes a finder and a set of node prompts. Its
judges write signals with the cluster id as fingerprint; its arc splits into
the prove, build and card nodes; its decisions become gates whose answers
reach the planner through the run, not a parsed comment. The desk's prompt
change chain and the broker's typed asks use the same card and the same gate.

## LE16. The line inside the product

The line is not a page of its own; it is a way the work moves, so it shows up
wherever that work already appears.

- **Status follows the line.** A cause's status is the line's honest summary
  of where it is: open while it waits to be admitted, in progress while a run
  builds it, in review while a card waits on a person, done once shipped (with
  a watch chip naming the day the watch ends), open again when a watch reopens
  it, dropped when a person drops it. A run never writes over a status the line
  already decided, and every status the line writes goes through the one task
  status path, so it lands in the task's history and notifies like a person's
  change. An open cause names a run only while that run can still act on it:
  live, or waiting to be resumed at a station. Any other run lets go when the
  cause opens again, so ground, the regroup, the quiet close and admission
  read it again (`packages/convex/convex/lib/runHold.ts`). At the run's own
  end a cause the line would start again (ready, with a goal it serves) keeps
  it until a person requeues it, since the next run would meet what this one
  met.
- **The task page tells the cause's story.** Under the station strip: the
  signals behind it, the goal it serves, its risk and readiness, the card and
  its answer, every run with its outcome, and the watch.
- **The run page is a report, not a graph dump.** It opens with what the run
  did and what is true now, then the path it took in phases (understand,
  prove, build, check, decide, ship) with each station's result in one line
  and a link to the session that did it, then the card, then earlier attempts
  on the same cause. The full graph sits behind a toggle.
- **The project owns its line.** The project page has a Line tab: the
  project's flow (the /line view scoped to it), its sources and their health,
  its stations with their prompts, and what each version of the line
  delivered (runs, ship rate, revise rate, reopens, cost), keyed by the graph
  hash every run records. Editing goes through /line/settings.
- **People hear about it.** A card waiting on you, a change shipped, and a
  watched cause that reopened each reach the person who answers for it, the
  same way other work does.
