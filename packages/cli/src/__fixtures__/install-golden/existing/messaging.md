# My project

User prose that lives ABOVE every codecast block. An install must leave this
byte-identical.

## Messaging

`cast send <session_id> "<text>"` starts a turn in another codecast session and can interrupt its work; your harness's own messaging tool does not reach those sessions. Send to change the recipient's next action, answer a question, prevent a concrete conflict, or deliver finished work. Keep routine progress, hypotheses and passing checks in your own session or task.

Every message costs the recipient a turn over its whole context. Read before you write: `cast read <id>` and `cast diff <id>` cost it nothing. Sessions found by search or the feed are history to read, not colleagues to ask; message an old session only when it still owns work that must change.

After accepting work from another session, send one result (commit or artifact, verification, caveats, required action), with `--done` if nothing is asked back; report earlier only for blockers or material changes. An inbound `<session-message from="…">` needs a reply only when it asks something, never when marked `intent="inform"` or `"done"`, and never just to acknowledge. When a wake (message, trigger, worker report) leaves nothing the person needs to hear, a check that found all well included, your whole reply is `[pass]`, with no words around it: the turn folds to one gray line and your pin stands. Never pass on a person's message. On any wake, what you say before the outcome (what you check, fix or hand on) goes in `[internal]…[/internal]`, each a whole message, and folds too; the outcome, a question and whatever the person asked for stay outside. A `<user-message from="…">` is a human: answer in this thread.

Check a session's diff before attributing changes to it, and its machine and checkout before assuming it explains your local tree. Multi-line bodies go through `cast send <id> - <<'EOF'`, never `"$(cat file)"`.

After fan-out work, tidy the human's inbox: `cast stash [id]` takes a session out of it while it keeps running, `cast restore [id]` brings one back, and `cast kill <id>` is the deliberate "done with it" (always name the id: killing your own session cuts you off mid-turn). Tell the human which sessions you hid or killed, and why. `cast guide messaging` has the rest.
<!-- cast @VERSION@ -->
<!-- /codecast-messaging -->

## House rules

A user's own section sitting BETWEEN two codecast blocks. Nothing may move it.

## Referencing objects

STALE REFERENCES BODY — the shared section that ten of the eleven snippets
refresh as a side effect of installing. The one that does not (`visual`) leaves
this text exactly as it stands.
<!-- /codecast-references -->

## Deploy notes

The last user section. It follows the codecast blocks, so anything that cuts a
block by "everything to end of file" destroys this paragraph.
