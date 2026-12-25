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

## Thread state

Pin a short state on this session saying where the work stands. The human sees it above the composer and on the inbox card, so they learn the situation without reading back.

**End every turn by declaring who acts next** with `--status`. It decides where the session files in the human's inbox:

- `blocked`: the work you were asked for is not finished and needs a human to go on (a choice, an answer, access, a step only they can take). Files under **Needs You**.
- `done`: the work you were asked for is delivered. Follow-ups or polish beyond it that you offer or suggest leave it done; read at leisure.
- `dormant`: a machine wakes you (a trigger you armed, a background task, another session's reply, a blocker on the task you hold: a PR, a decision, a time, or a wait you set on another task while holding yours). Only when you can **name the wake** in the text; if you can't say what resumes you, you are `blocked`.
- `working` (the default): still moving.

`done` and `dormant` cover only the turn that declares them, and a message from the human takes the pin down, so declare again at the end of each turn. Never park an ask in prose and go dormant: queue it with `cast decide`, then declare dormant.

A worker report or automatic wake is a chance to act internally. If the person has nothing new to act on or learn, finish quietly after setting `cast state --status`. When a reply matters, tell them what changed. Leave standing questions in the pin.

The first line says where the work stands **now**, for a reader with no context: one thought, about 60 characters, plain words; if it waits on someone, name them. Include only the details that matter. The pin holds the current questions across turns. Keep it within 1,200 characters, giving questions priority over progress.

- `You:` one line per open question. Write each question in full with the choices or facts needed to answer it. Keep its decision card for answering and remove the question once settled.
- `Done:` what is finished, short items joined by ` · `; proof counts ("tests green")
- `Next:` what happens next and when, in local time: the running job, your next step, or what wakes you

Leave IDs, hashes, branches, paths and UTC stamps in the transcript unless the human needs one, and never repeat the first line or write a line that says "nothing".

```bash
cast state --status done "Shipped: all four fixes verified in the browser"
cast state --status dormant - <<'EOF'   # multi-line, exact newlines preserved
Waiting on CI for the sync fix
Done: fix pushed · unit tests green
Next: 3 PM re-check, then merge if green
EOF
cast state --status blocked - <<'EOF'
Release is waiting on a signing key
You: add it to the repo secrets: `gh secret set SIGN_KEY < key.p12`
Next: re-run the release, then verify the download
EOF
```

`cast guide state` has the rest.
<!-- cast @VERSION@ -->
<!-- /codecast-state -->
