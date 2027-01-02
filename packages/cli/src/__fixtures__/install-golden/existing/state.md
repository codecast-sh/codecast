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
- Change `chg-7`: `cast change ls`
- Deploy `dp-19`: `cast line deploy targets`
- Issue `eg-22`: `cast events groups`
- Metric `mw-12`: `cast metrics ls`
- Replay `rp-311@1:23`: `cast replay ls`

Write the bare ID by default (`Filed under ct-4102.`); it reads as a sentence and renders in full. An ID alone on its line is a live card: a metric's chart, an issue's last 72h, a flow's steps. Write `@[Title id]` (`@[Fix the auth race ct-4102]`) when the sentence needs the name. Never paste a 32-character internal ID: it renders as a blob, and every command takes the short one. Keep IDs out of titles: people read them alone, so name the work in words.
<!-- cast @VERSION@ -->
<!-- /codecast-references -->

## Deploy notes

The last user section. It follows the codecast blocks, so anything that cuts a
block by "everything to end of file" destroys this paragraph.

## Thread state

Pin a short state on this session saying where the work stands. The human reads it on the inbox card.

**End every turn by declaring who acts next** with `--status`. It files the session in the inbox of the person it belongs to, whoever else it deals with: ask what work is left and whose move it is.

- `blocked`: something is left that only they can move (a choice, an answer, access, a step by hand), or a colleague who cannot wake you. Files under **Needs You**, even while other work goes on.
- `done`: nothing they asked for is left. Offers and problems you noticed leave it done.
- `dormant`: something is left and will wake you (a trigger you armed, a background task, another session's reply, a colleague's answer to your card, a blocker on the task you hold). Only when the text can **name the wake**; otherwise you are `blocked`.
- `working` (the default): still moving.

`done` and `dormant` cover only the turn that declares them, and a message from the human takes the pin down: declare again each turn. Never park an ask in prose and go dormant: queue it with `cast decide`, then declare dormant.

The first line says where the work stands **now**, for a reader with no context: one thought, about 60 characters, plain words; if it waits on someone, name them. Then, only when they carry something:

- `You:` one line for each thing you need from that person, never a colleague, nor what another session already asks them, most pressing first, written to be acted on from the inbox card alone: the question or step itself, the choices and your pick, what waits on it and by when. Never a command to type
- `Done:` what is finished, short items joined by ` · `; proof counts ("tests green")
- `Next:` what happens next and when, in local time, or what wakes you

Leave IDs, hashes, branches, paths and UTC stamps in the transcript unless the human needs one. Never repeat the first line or write a line that says "nothing".

```bash
cast state --status done "Shipped: all four fixes verified in the browser"
cast state --status dormant - <<'EOF'
Waiting on CI for the sync fix
Done: fix pushed · unit tests green
Next: 3 PM re-check, then merge if green
EOF
cast state --status blocked - <<'EOF'
Checkout is ready except for one price
You: who pays the new price, new customers only (my pick) or everyone? The 5 PM release waits on it
Next: release, then check a real order
EOF
```

`cast guide state` has the rest.
<!-- cast @VERSION@ -->
<!-- /codecast-state -->
