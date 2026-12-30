
## Thread state

A pinned, agent-maintained status per thread (cast state). Adds `cast state "…"` so an agent keeps a short pinned state on its session: what it is working on, whether that work is in progress, blocked on you, or done, and the detail behind it. It shows above the composer and on the inbox card, and the status colors the row, so blocked and finished sessions stand out in the list. The agent rewrites it as the work moves; the dashboard shows how far the thread has run since it was last written, so a neglected one reads as stale rather than current.

Run `cast guide state` for the commands and flags. The guide ships inside the binary you run, so it always matches the `cast` that will execute them.
<!-- cast @VERSION@ -->
<!-- /codecast-state -->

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
