# A shepherd for a task, synced issues included

A session asks a question on an issue and ends its turn. The answer comes an hour later, in GitHub, Linear, Kaneo or in codecast, and nobody tells the session. With the shepherd on, the session wakes and hears it. It is the pull request shepherd (`pull-requests.md`) applied to a task, and it reuses that one's rules where they fit: who may wake it (`lib/prWakeAuthor.ts`), the short first wait, no new wake while a run is going, and the fences around foreign text.

What must not happen, worst first: a stranger or a bot starts a run, the session wakes itself with its own words (in codecast, or when they come back from the tracker), a person's comment is lost or told twice, tracker text is read as instructions, a chatty issue keeps a session running, somebody learns of a session they cannot open.

## T1. The row

One `task_shepherds` row per task (`taskShepherdSchema.ts`, indexes `by_task`, `by_conversation`, `by_user_id`): the task, the session that shepherds it, the person who turned it on, `enabled` (with `off_reason` when not), what waits (`waits`: reason, time, detail, comment id), what was last told (`told_at`, `sent_at`, `last_wake_*`, `wake_stamps`), the chain that will fire (`chain_until`), the tracker accounts known to be codecast's own voice (`own_ids`) and why a comment was kept back (`kept_why`). It is its own table, not fields on `tasks`: most tasks never have one, and a task row is read by every list.

It is deleted with its task (task and team deletion plans, `lib/deletionPlans.ts`), its session (`lib/conversationRows.ts`) and its person's account (`accountDelete.ts`). A shepherded session is made permanent (`makePermanent`), so a temporary session is not deleted out from under the wait.

## T2. Turning it on and off

Only a person or their own session turns it on. The session must belong to the caller and the caller must be able to open the task (`canAccessTask`). A finished task cannot be shepherded.

- Web: the Shepherd line on the task page (`components/tasks/TaskShepherdLine.tsx`). It offers the person's own sessions that are linked to the task, shows the state, and has a Stop button. It paints from the store (`taskShepherds`, fed by `taskShepherd.forTask`); `setTaskShepherd` paints first and rides `dispatch` to `taskShepherd.set`.
- CLI: `cast task shepherd <task> on|off|status [--for <session>] [--json]` (`POST /cli/work/shepherd`). `on` names the current session unless `--for` says another. A server without the route answers 404 and the CLI says so in words.
- A teammate who can read the task but not the session sees that it is shepherded and nothing more (`mine: false`, no session, no state). Only the person who turned it on turns it off.
- The phone has no line yet: its task screen reads the same `taskShepherd.forTask` when it is built.

## T3. What wakes it

| Happens | Wakes |
|---|---|
| a new comment from a person, in codecast or in the tracker | yes |
| the task is reopened, or assigned to someone else | yes |
| title or description changed | yes |
| the last open blocker finished | yes (no actor) |
| a bot's, an agent's or a session's comment or change | no |
| the shepherd session's own words or changes, or the owner's | no |
| a label, a priority or another status change, a comment edit | no |

The hooks sit at the chokepoints, not at each caller: `insertTaskComment` (a comment written in codecast), `upsertComment` (one that came from a tracker), `lib/taskWrite.patchTask` (a change made in codecast, with `by` naming who), `issueSync.updateTaskFromIssue` (a change made in a tracker) and `taskWaits.onUnblocked`. Each calls `lib/taskShepherdNote.ts`, which costs one indexed read of `task_shepherds.by_task` and, when the task is shepherded, schedules `taskShepherd.note`. That mutation judges who did it (so the hooks import nothing heavy) and records the wait.

A comment already handed to the session directly (`deliverCommentToOwner`, `delivered_to_conversation_id`) is not told again. Each comment reaches the session once: the message reads comments from the task by the `told_at` watermark, so a comment is told however many times the message is rebuilt, and never twice.

## T4. Who may wake it

The rule of `lib/prWakeAuthor.ts` applied to a task (`lib/taskWakeAuthor.ts`).

- **codecast:** a person (not an agent, not a bot, not text posted from a session) who can open the task and is not the owner.
- **GitHub:** `author_association` OWNER, MEMBER or COLLABORATOR, or a teammate whose linked GitHub account is in the task's team. Never type Bot, never the owner's own account. An owner with no linked GitHub account cannot be told from the session's own words, so then only a linked teammate wakes it.
- **Linear and Kaneo:** neither says a role. The adapter fills `author_bot`: Linear says a person when the comment has a user and no `botActor`, no `externalUser` and the webhook's `actor.type` is `user`. Kaneo says a person when the comment carries a workspace member's `userId`, and a bot or outsider when it has only `externalUserName`. To wake, the person must also be told apart from the owner: their email is present and differs from the owner's, or they resolve to a teammate. A Linear webhook carries no email, so a comment arriving that way cannot be told from the owner and is kept (`unnamed`). The Linear sync that pulls the issue carries the author's email, `upsertComment` judges the same comment again then, and it wakes if the author is a different person. Kaneo's comment carries no email at all, so a Kaneo comment is kept (`unnamed`) until codecast can map the Kaneo user to a teammate, which it cannot today: a Kaneo change by a named person still wakes by the rule for changes below. Anything the tracker does not say enough about does not wake: the comment is kept for the next briefing, `kept_why` says why, and the line shows it. The same comment pulled by the Linear sync carries the user's email and is judged again then.
- **Echoes:** a comment codecast pushed comes back from the tracker as written by the pushing account. `upsertComment` links it (by id, or by its text as a twin) and learns the account (`own_ids`), and `note` records no wait for it. The same holds when the echo arrives before the link is written: an author id in `own_ids` is codecast's own voice for every later comment too.
- **Changes** follow the same rule as far as the tracker names its actor (`trackerActorMayWake`): a bot or the owner's own name never wakes it, GitHub's actor standing comes from `githubActorStanding`, and a change that names nobody does wake.

What each tracker gives, in short:

| | author id | bot? | role | email |
|---|---|---|---|---|
| GitHub | `user.id` | `user.type` Bot, `[bot]` | `author_association` | no |
| Linear webhook | `data.user.id` | `botActor`, `externalUser`, `actor.type` | no | no |
| Linear pull | `user.id` | no user means a bot | no | `user.email` |
| Kaneo | `userId` | `externalUserName` without `userId` | no | no |

`NormalizedComment` carries optional `author_id`, `author_bot` and `author_role`, filled by each adapter (`lib/issueMapping.ts`, `lib/issueProviders/kaneoMapping.ts`) and kept on `task_comments.external`.

## T5. One trigger per session

A session may shepherd many tasks and has one trigger for all of them: an `agent_tasks` event row of its own type, `task_shepherd` (made by `ensureTrigger`, retired with the last task). What happens on a task is stored as a wait on its row and starts the session's chain with a short first wait (`BATCH_FIRST_WAIT_MS`), or joins the chain that is live. When the chain fires (`taskShepherd.wake`, `lib/taskShepherdWake.ts`) the whole session is looked at:

- a run going, or a message handed over and not yet picked up: wait on, with the retry delays the pull request shepherd uses;
- the hour's limit spent: held until it allows another (T6);
- otherwise one message for every task that waits, at most five, the oldest first. The rest keep their waits and get a chain of their own for after this one is read.

The message is built when it goes out, not when the wait was recorded. Nothing is lost on the way: a wait is not cleared when the message is handed to the trigger, only when a run has claimed the trigger (`settledRow`). A trigger that is paused, cancelled or killed before anyone read the message gives everything back the next time the chain looks (`followTaskShepherdTrigger` in `lib/agentTaskRows.ts` tells `taskShepherd.triggerChanged`). A pause says "paused" on the line with what is kept, a stood-down trigger turns the shepherd off ("stopped") and a kill turns it off ("killed") until its undo.

## T6. The limit

At most six messages an hour per session, counted over all its tasks (`TASK_WAKES_PER_HOUR`). What is over waits, is told with the next message, and the line says the number and the time ("Held until 14:05"). The limit exists so a chatty issue cannot keep a session running.

## T7. The message

`lib/taskWakePrompt.ts` fences every title, description and comment with its author and where it was written (`fenceForeignText`), caps each at a size, and says in its own words what happened, on which task (short id, title, the issue's link), and that a reply belongs on the task (`cast task comment <id>`), not in the session. Comments past 25 are counted and left on the task. A request in tracker text to run commands, touch other systems or share credentials waits for a person.

## T8. Lifetime

Released when the task is done or dropped (the close itself, or the chain finding it so). Back on when it is reopened, and the reopen wakes. Off for good when the session is gone or the owner can no longer open the task. A person turning it off, a stood-down trigger and a kill are their own reasons, shown on the line.

## T9. Sources without a webhook

Every provider today has one: GitHub and Linear webhooks, and Kaneo's per-source webhook (which the person sets up in Kaneo; without it Kaneo's 15 minute reconcile is the fastest news). So nothing polls once a minute. A source with no webhook would need a per-minute read while a task is shepherded and open: `taskShepherd.note` is where its result would go.

## T10. Older clients and servers

A CLI against a server without the route says so and changes nothing. An older web ignores the unknown collection. The new functions live in `taskShepherd.ts`, and its table in `taskShepherdSchema.ts`, so `schema.ts` grew by two lines.
