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
- Change `chg-12`: `cast change ls`
- Deploy `dp-1972`: `cast line deploy targets`
- Issue `eg-2242`: `cast events groups`
- Metric `mw-12`: `cast metrics ls`
- Replay `rp-311@1:23`: `cast replay ls`

Write the bare ID by default (`Filed under ct-4102.`); it reads as a sentence and renders in full. An ID alone on its line is a live card: a metric's chart, an issue's last 72h, a flow's steps. Write `@[Title id]` (`@[Fix the auth race ct-4102]`) when the sentence needs the name. Never paste a 32-character internal ID: it renders as a blob, and every command takes the short one. Keep IDs out of titles: people read them alone, so name the work in words.
<!-- cast @VERSION@ -->
<!-- /codecast-references -->

## Deploy notes

The last user section. It follows the codecast blocks, so anything that cuts a
block by "everything to end of file" destroys this paragraph.

## Forks & Sessions

Choose by who owns the result. **Work you delegate and report back on goes to `cast spawn --subagent`**: implementers, reviewers, parallel audits, workers under a plan you drive. They nest under this session and you deliver the combined result. Use them instead of your harness's built-in subagent tool for delegated work; that tool stays fine for a quick read-only search inside one turn.

Plain `cast spawn` and `cast fork` create independent threads in the human's inbox for them to steer separately. Use them only when the human asks; if the handoff is your idea, propose it first. Parallelism, a fresh context, another agent, a label or a worktree do not decide ownership. A brief that says "report back to me" describes a worker.

```bash
cast spawn --subagent -- "<task>"                # a worker under this session; -- ends the options
cast spawn --subagent --agent codex -- "<task>"  # a worker on another backend
cast spawn --subagent -- - - <<'EOF'             # several briefs in one heredoc, split at lines of ---
…first brief…
---
…second brief…
EOF
cast fork "<direction>" ["<direction>" ...]      # human-requested branches of this conversation
cast exec "<prompt>"                             # run now, print the result, exit (no inbox card)
cast switch --agent codex                        # continue THIS session on another agent (or --model)
```

Before several workers, run `cast usage --all --json`: put each where there is room. Multi-line prompts go through `-` and a heredoc, never `"$(cat file)"`. Every launch starts at once and knows only what you give it, so seed each with a self-contained brief, and tell the human in one line what runs where.

**Workers** are full sessions: `cast send <id>` for follow-ups, `cast read <id>` for results. A worker that settles wakes you with a message naming it, so after delegating you can end your turn; to wait here, `cast sessions <id>… --until` returns once each has settled.

**Forks** branch this conversation just before the latest user message. With several directions you take the first in place and each other becomes a branch, so issue one `cast fork` with all of them and carry on with the first. When forking is your own idea, pass `--tip`. A branch receives its direction as its human's next message and reports to nobody: never message, monitor or coordinate branches.

`--cloud` on `spawn` or `fork` runs the session on the person's cloud host, starting from this checkout as it stands, and `cast migrate` moves sessions between machines when the human asks. `cast guide forks` covers cloud hosts, folder sync, labels and migration.

Keep scratch files out of project roots and checkouts: every folder under `~/src`, `~/work` or `$HOME` shows up in the person's app as a project. Output you can lose goes in `$TMPDIR`. A patch or backup you keep goes in `$(git rev-parse --git-common-dir)/codecast/` or on a branch, and your reply says where; a copy of the repo is a `cast ws acquire` worktree.
<!-- cast @VERSION@ -->
<!-- /codecast-forks -->
