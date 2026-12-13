# My project

User prose that lives ABOVE every codecast block. An install must leave this
byte-identical.

## Messaging

STALE MESSAGING BODY — a short stand-in for whatever an older CLI wrote here.
Installing the `messaging` snippet must replace this block rather than stack a
second copy under it.
<!-- /codecast-messaging -->

## House rules

A user's own section sitting BETWEEN two codecast blocks. Nothing may move it.

## Referencing objects

Every codecast object has a short ID. Written anywhere (a message, comment, doc or prompt), it renders as a live reference: title, state and a link.

- Session `jx7c6zk`: `cast feed`, `cast search`, `cast context`
- Message `jx7c6zk:412` (a stretch `jx7c6zk:412-418`): the line numbers `cast read` prints; never a bare `L412`
- Task `ct-4102`: `cast task ls`, `cast task ready`
- Plan `pl-88`: `cast plan ls`
- Trigger `tr-42`: `cast trigger ls`
- Doc `doc:<id>`: `cast doc ls`, `cast doc search`
- Call `cl-42`: `cast calls`
- Flow `flow:change`: `cast flow ls`
- Deploy `dp-1972`: `cast line deploy targets`
- Issue `eg-2242`: `cast events groups`
- Metric `mw-12`: `cast metrics ls`
- Replay `rp-311@1:23`: `cast replay ls`

Write the bare ID by default (`Filed under ct-4102.`); it reads as a sentence and renders in full. An ID alone on its line is a live card: a metric's chart, an issue's last 72h, a flow's steps. Write `@[Title id]` (`@[Fix the auth race ct-4102]`) when the sentence needs the name. Never paste a 32-character internal ID: it renders as a blob, and every command takes the short one.
<!-- cast @VERSION@ -->
<!-- /codecast-references -->

## Deploy notes

The last user section. It follows the codecast blocks, so anything that cuts a
block by "everything to end of file" destroys this paragraph.

## Tasks & Plans

A human tracks your work through a dashboard: report status through tasks and plans, not chat. Your harness's todo list is for steps inside this session; work that needs the board's tracking is a task.

**Tasks are selective.** Self-contained work you will finish in this session needs no task, even when it changes code or fixes a bug. File one when the work needs tracking, coordination or a handoff, or the user asks. Tasks are internal by default; add `--human` only when the human must see and manage it themselves (a decision only they can make, a manual step). `--from-meeting` is only for tasks people decided in a meeting or conversation, never your own work.

**Finishing files nothing.** Follow-up work and bugs you find along the way are not tasks. Fix what you can within the work you were given; name the rest as suggested next steps in your reply, and the human decides what to pursue.

**Leave priority to the person and the priorities pass.** File at the default, medium, which the pass raises when a priority needs the task. `-p high` only when a person said it comes first or a call weighed it and agreed; `urgent` when people are broken in production now; `low` for follow-ups found along the way.

**Plans are for coordination** across several tasks or sessions; many steps alone do not warrant one. Split one task's real steps into subtasks with `--parent`, shallow and small, and never mirror a plan as a subtask tree. Check for existing work before creating (`cast task ls -q "<topic>"`, `cast plan ls -q`, `cast task ready`), and file under a project when one fits (`cast project ls`).

**Record what work waits on.** Work waiting on a task, a PR to merge (`#42:checks`: green CI), a decision or time gets a blocker, not a comment: `cast task dep ct-200 --blocked-by "#42"` keeps it off the ready list. To park, block the task you hold, go `dormant` naming the blocker, end your turn: its clearing wakes you.

**Bind before you build.** `cast task start <id>` (or `cast plan bind <id>`) claims the work and binds this session; unbound work is invisible to the human tracking it. Move the binding when your focus moves. Claim a parent once and advance its subtasks with `update` and `done`; never `task start` your own subtask. A task has one owning session: starting one another session is still working on is refused until you settle with it who continues (`--take` once agreed).

**Keep the bound item true.** When scope or approach shifts, rewrite the title and description, comment at milestones and changes of direction, move status the moment it changes, and mark done only what you verified. Progress comments (`-t progress`) reach nobody's inbox; `-t blocker`, `-t review` or an `@handle` reach followers. A choice only a human can make is a `cast decide`, never a comment. An assignee is who answers for the task being done, never who may work on it: any session may work any task. Another name on a task is never a reason to stop.

**Hand a code change off with a guide.** The reviewer sees only a diff. With `--guide -` on `cast task handoff`, walk them through the change in the order that explains it best (not file order): one heading per step with its `file:start-end` on the heading line, and why that piece exists under it. The guide reaches the review, the pull request and the Changes story.

If bound to a plan, post progress and directional decisions there (`cast plan comment <plan_id> "…"`, `-d -r "why"` for a decision). If blocked, say so: **BLOCKED: <reason>** (needs a human), **NEEDS_CONTEXT: <what>** (escalates to the user), **DONE_WITH_CONCERNS: <concern>** (finished, flagged for review). After compaction, reground with `cast task context --current` / `cast plan context --current`, not memory.

```bash
cast task create "Title"                       # --blocked-by "#42", --parent, --plan, --project, --human
cast task start <id> | done <id> -m "what you verified"
cast task comment <id> "…" -t progress
cast task update <id> -t "…" -d "…" -s <status>
cast task handoff <id> --status done --evidence "<what you verified>"
cast plan create "Title" -g "goal" --steps -  # "Step :: done means" per line; a blank line starts a wave needing the one before
```

`cast guide tasks` has the full command reference.
<!-- cast @VERSION@ -->
<!-- /codecast-work -->
