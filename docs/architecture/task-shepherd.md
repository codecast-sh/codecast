# A shepherd for a task, synced issues included

A session asks a question on an issue and ends its turn. The answer comes an hour later, in GitHub, Linear, Kaneo or in codecast, and nobody tells the session. With the shepherd on, the session wakes and hears it. It is the pull request shepherd (`pull-requests.md`) applied to a task, and it reuses that one's rules where they fit: who may wake it (`lib/prWakeAuthor.ts`), the short first wait, no new wake while a run is going, and the fences around foreign text.

What must not happen, worst first: a stranger or a bot starts a run, the session wakes itself with its own words, an agent's change wakes another person's session, a person's comment is lost or told twice, tracker text is read as instructions, a chatty issue keeps a session running, somebody learns of a session they cannot open, a teammate takes over a shepherd that runs.

## T1. The row

One `task_shepherds` row per task (`taskShepherdSchema.ts`, indexes `by_task`, `by_conversation`, `by_user_id`): the task, the session that shepherds it, the person who turned it on, `enabled` (with `off_reason` when not), what waits (`waits`: reason, arrival time, detail, comment id), what is kept (`kept`, B below), what was last told (`told_at`, `sent_at`, `last_wake_*`, `wake_count`, `wake_stamps`), the trigger that carries its message (`trigger_id`) and the chain that will fire (`chain_until`). It is its own table, not fields on `tasks`: most tasks never have one, and a task row is read by every list.

It is deleted with its task (task and team deletion plans, `lib/deletionPlans.ts`), its session (`lib/conversationRows.ts`) and its person's account (`accountDelete.ts` purges each session's rows). When a row goes this way and the session shepherds nothing else, its trigger stands down (`taskShepherd.rowsGone`, scheduled by `adminDeleteTask`, the task plan and the session plan). A shepherded session is made permanent (`makePermanent`), so a temporary session is not deleted out from under the wait.

## T2. Turning it on and off

Only a person or their own session turns it on. The session must belong to the caller and the caller must be able to open the task (`canAccessTask`). A finished task cannot be shepherded.

- **A running shepherd is its person's.** While a row is on and another person's, `turnOn` refuses and changes nothing. The message names the holder when the caller may open that session and says "A teammate" otherwise. The same person may move it between their own sessions, and a row that is off may be turned on by anyone who may today.
- Web: a shepherd says nothing until it needs somebody. Nobody turned it on: no button on the page, only an item in the task's menu (`TaskShepherdMenuItem`: "Shepherd this task", or "Shepherd with" and one entry per own session when there are several). On: the session's row in the task's sessions carries one quiet mark (`ShepherdMark`), and every word (waiting, held until, message sent or read, the limit) is its tooltip (`ShortcutTooltip`, label and hint, the same words in `aria-label`, shown on keyboard focus, held shut while its menu is open). Its menu holds "Resume shepherding", "Send N kept changes" and "Stop shepherding". A short line (`TaskShepherdLine`) stays only when the session is not shown on the page, and for a teammate's session, where the lone mark says "A teammate's session" on hover. `setTaskShepherd` paints first and rides `dispatch` to `taskShepherd.set`. A refusal comes back to the caller, which puts the old row back (`restoreTaskShepherd`) and shows the reason as a toast.
- CLI: `cast task shepherd <task> on|off|status|tell [--for <session>] [--json]` (`POST /cli/work/shepherd`). `on` names the current session unless `--for` says another. A server without the route answers 404 and the CLI says so in words.
- A teammate who can read the task but not the session sees that it is shepherded and nothing more (`mine: false`, no session, no state). Only the person who turned it on turns it off or presses Tell.
- A task whose row is gone answers an explicit off row to whoever may read the task, because the feed is a delta and silence would leave a stale "on" in the cache.
- The phone has no line yet: its task screen reads the same `taskShepherd.forTask` when it is built.

## T3. What wakes it

| Happens | Wakes |
|---|---|
| a new comment from a person, in codecast or in the tracker | yes |
| the task is reopened, or assigned to someone else, by a person | yes |
| title or description changed by a person | yes |
| the last open blocker finished | yes (no actor) |
| a bot's, an agent's or a session's comment or change, whoever's agent | no |
| the shepherd session's own words or changes, or the owner's | no |
| a tracker change that names nobody, or only a name | no, kept |
| a label, a priority or another status change, a comment edit | no |

The hooks sit at the chokepoints, not at each caller: `insertTaskComment` (a comment written in codecast), `upsertComment` (one that came from a tracker), `lib/taskWrite.patchTask` (a change made in codecast, with `by` naming who), `issueSync.updateTaskFromIssue` (a change made in a tracker) and `taskWaits.onUnblocked`. Each calls `lib/taskShepherdNote.ts`, which costs one indexed read of `task_shepherds.by_task` and, when the task is shepherded, schedules `taskShepherd.note`. That mutation judges who did it and records the wait.

**An agent's change never wakes.** `by.conversation_id` or `by.agent` says an agent made it, whoever's session it was (`tasks.update` with a session, `moveTaskStatus` with an agent actor, `handTask`). The web's own press carries only the person (`webUpdate`), so it counts as a person's.

**Time is arrival time.** The watermark (`told_at`), a wait's `at`, `sent_at` and the read of the comments all use the moment the thing reached codecast (`_creationTime` for a comment). A tracker's own clock says nothing about which side of a message a late webhook fell on, so it shows in the message text only. A comment already handed to the session directly (`deliverCommentToOwner`, `delivered_to_conversation_id`) is not told again.

## T4. Who may wake it

One function judges a comment and a change alike (`trackerCommentVerdict` in `lib/taskWakeAuthor.ts`). It returns wake, or a `why`: `bot`, `own`, `role` or `unnamed`.

- **codecast:** a person (not an agent, not a bot, not text posted from a session) who can open the task and is not the owner.
- **GitHub:** `author_association` OWNER, MEMBER or COLLABORATOR, or a teammate whose linked GitHub account is in the task's team. Never type Bot, never the owner's own account. An owner with no linked GitHub account cannot be told from the session's own words, so then only a linked teammate who has signed in to codecast wakes it (`hasSignedIn`): a GitHub organization import makes a member for every account, the owner's own among them.
- **Linear and Kaneo:** neither says a role. The adapter fills `author_bot`. To wake, the person must be a person (`bot === false`) and be told apart from the owner: an email that differs from the owner's, or a resolved teammate. A display name proves nothing.
- **Changes** from a tracker follow the same rule. The tracker must say who made the change and codecast must be able to tell that person from the owner and from a bot. The reconcile every 15 minutes, the Linear pull and Kaneo carry no actor, so their changes are kept. A GitHub edit by an owner with no linked GitHub account is kept as well.
- **Echoes:** a comment codecast pushed comes back from the tracker as written by the pushing account. `upsertComment` links it by id, or by its text as a twin, and `note` records no wait for it. Codecast never learns an account as the owner's voice from a text match. Where it cannot tell whose connection pushed a comment, the comment is kept and not dropped.

What each tracker gives, in short:

| | author id | bot? | role | email |
|---|---|---|---|---|
| GitHub | `user.id` | `user.type` Bot, `[bot]` | `author_association` | no |
| Linear webhook | `data.user.id` | `botActor`, `externalUser`, `actor.type` | no | `actor.email` when sent |
| Linear pull | `user.id` | no user means a bot | no | `user.email` |
| Kaneo | `userId` | `externalUserName` without `userId` | no | no |

## T4b. What is kept, and the press that lets it through

Something that may not wake the session and is no agent's, bot's or owner's word (`role` and `unnamed`, for comments and for changes) is kept on the row as a small capped list (`kept`, at most 10, one entry per comment or change, who and where and when). **What is kept goes only when the person sends it.** A message never carries the words of a kept comment, whatever started it. It names the kept things in a "Kept, not sent" line (who, where, what) whose words say they did not wake the session and that the person decides, and ends with "Ask the person." A message that was read does not drop a kept entry. An entry goes when it is pressed, when its comment is deleted, when it is judged anew and may wake (a comment seen again with more to say, an email the first sighting lacked), when the person turns the shepherd off, or by the cap.

**A comment goes in a message only when the author rule lets it (a list of what may go, not of what to leave out).** `gatherBrief` (`lib/taskShepherdBrief.ts`) applies the rule to every comment that is not one of the waits, at the time the message is built: a person who wrote it in codecast, a bot's comment as before, or a tracker comment whose stored row (provider, login, `author_bot`, `author_role`, with the teammate check) the rule of T4 says wakes. Anything else stays out and is counted in one line without names or words ("2 more comments are on the task and were not sent"), never twice with the kept line. A stored row has no email, so a Linear or Kaneo person known only by email passes as a wait and not here. An owner with no linked GitHub account cannot be told from their own GitHub comments, so those count and never come back as somebody else's. What is still kept stays out even if the rule would pass it now. So a comment nobody judged (it came while the task was closed, or it was cut from the kept list by the cap) never goes out by default, and nothing remembers cut ids.

**A close keeps what is kept.** Done and dropped take the waits but keep the kept list (`kept`), and the line draws none of it while the shepherd is off. The reopen brings it back with its buttons, and judges the comments that came while the task was closed by the same rule (`keepWhileClosed`): those that may not wake are kept, within the cap of 10, and the rest are in the count line. A teammate's comment in the same gap goes with the next message. A kill and its undo does the same for what came while it was killed. A press made before a close is not lost either: the close keeps the waits marked `pressed` (a pressed comment or a pressed kept change), the line draws nothing while off, and the reopen sends them even when the owner reopened it. Pressed comments also take the room first when more than 25 are read, so a press is never the one left out. Turning it off by hand, a gone session or lost access still clear the list (`taskShepherd.allowList.test.ts`).

**The description and the title.** While a kept entry says the description was edited, the message says only that it changed and does not print it, because the text as it stands holds the unconfirmed edit. A press of that entry prints it. The title is the one exception: it is the task's name, it is fenced, and it stays in every message.

The owner's line payload carries each kept thing with who, where, what, why it did not wake the session (`role` or `unnamed`) and the comment's id when it is a comment. Nobody else gets it, a teammate who can open the session included. A comment deleted since is left out of the payload, dropped at the next keep or press, and not named in a message.

The press is `taskShepherd.tell`, for the owner only, with three picks: one comment (`comment_id`), the changes no comment carries (`changes`), or everything (neither, which is what `cast task shepherd <task> tell` sends). A pick moves just those into the waits and starts a chain, and the rest stay kept. It answers how many it moved (`told`), and a window whose press moved nothing puts its painted row back. A pressed comment's wait is stamped with the time of the press (never at or before a message that is out) and marked `pressed`, so the message reads it even when the watermark (`told_at`) has moved past the comment, and a message that was read settles it like any wait: a comment sent and read is over. Kept things wake nothing by themselves, so a change kept while nothing else happens waits until the person sends it (`taskShepherd.tell.test.ts`, `taskShepherd.keptOnly.test.ts`).

## T5. One trigger per session

A session may shepherd many tasks and has one trigger for all of them: an `agent_tasks` event row of its own type, `task_shepherd` (made by `ensureTrigger`, retired with the last task). What happens on a task is stored as a wait on its row and starts the session's chain with a short first wait (`BATCH_FIRST_WAIT_MS`), or joins the chain that is live. When the chain fires (`taskShepherd.wake`, `lib/taskShepherdWake.ts`) the whole session is looked at:

- a run going, or a message handed over and not yet picked up: wait on, with the retry delays the pull request shepherd uses. A long run ends the chain after its retry limit and the end of that run starts it again (below), so nothing waits with nobody coming back.
- the hour's limit spent: held until it allows another (T6).
- otherwise one message for every task that waits, at most five, the oldest first (a rebuild of an unread message starts with the tasks it was for). The rest keep their waits and go when the run that reads this message ends.

**The message is built when it goes out.** Comments that wait are read by their ids, and the rest from the newest back, within a cap of 300 reads and 25 shown. The message says how many were left out, and how many comments the author rule held back (T4b).

**Nothing is lost, nothing told twice.** A wait is not cleared when the message is handed to the trigger, only when a run has finished since the message went out (`settledRow`, `last_run_at`). A claim proves nothing: the machine claims first and sends after, so a send that failed or a machine that went offline leaves the claim on a trigger whose session got nothing. The retry delivers the message then, and after the last failure what it said is owed again. While a run that claimed the message is going the line says told, and a row that goes off in that time counts it as heard, since that run is most often the one that closed the task (`beingRead`). One helper settles a row (`settleRow`, and `settleBeforeOff` before a row goes off), and every path that clears `sent_at` settles first: a close and a reopen, a kill and its undo, a stopped trigger. A message nobody has read is rebuilt only when something new came. A rebuild is the same wake, with no stamp and no count, and the count (`wake_count`) is taken from the settled row.

**Trigger events** (`followTaskShepherdTrigger` in `lib/agentTaskRows.ts`, which `patchTask` runs on every write of an `agent_tasks` row) tell `taskShepherd.triggerChanged` what happened and which trigger. It acts only on rows that hold that trigger id. The modes are `spent`, `killed`, `rearm`, `pause`, `resume` and `ended` (the run stopped without spending the trigger). `ended`, `resume` and `rearm` start a chain when something waits. One write does not pass through `patchTask`: `orgHandoff` cancels scheduled or paused role triggers, which never belong to a session shepherd.

Moving a shepherd that is on to another of the person's own sessions (`turnOn`) settles the old message first, then carries the waits, what is kept and the watermark to the new session, starts its chain when something waits, and stands the old session's trigger down when that was its last task. A message already handed to the old trigger for other tasks is not taken back. Turning on from off starts clean.

A pause shows as the mark turned to a pause sign, and the mark's menu carries a "Resume shepherding" press that goes through the existing trigger action. A stood-down trigger turns the shepherd off ("stopped") and a kill turns it off ("killed") until its undo.

## T6. The limit

At most six messages an hour per session, counted over all its tasks (`TASK_WAKES_PER_HOUR`). What is over waits, is told with the next message, and the line says the number and the time ("Held until 14:05"). The limit exists so a chatty issue cannot keep a session running. A rebuild of an unread message is not a new wake and is allowed when the hour is spent.

## T7. The message

`lib/taskWakePrompt.ts` fences every title, description and comment with its author and where it was written (`fenceForeignText`), caps each at a size, and says in its own words what happened, on which task (short id, title, the issue's link), and that a reply belongs on the task (`cast task comment <id>`), not in the session. A request in tracker text to run commands, touch other systems or share credentials waits for a person.

## T8. Lifetime and the line

Released when the task is done or dropped (the close itself, or the chain finding it so), keeping what is kept for the reopen (T4b). Back on when it is reopened, and the reopen wakes. Off for good when the session is gone or the owner can no longer open the task. A person turning it off, a stood-down trigger and a kill are their own reasons.

Every state that waits for the person can be answered where it stands. A kept comment carries one action, "Tell the session", on the comment itself in the task's comments (`ShepherdKeptAction`), with the reason it did not wake the session in its tooltip, and the tracker named as `trackerName` names it, and no row under the line. Changes that carry no comment are one item in the mark's menu. Off by itself (stopped, killed, access lost, session gone) is the mark alone, the radio with a slash through it in the same quiet tone (on is the radio, paused a pause sign in yellow), with the reason in its tooltip, and it goes when a person turns the shepherd on again. Done and dropped show nothing. Paused has "Resume shepherding" in the mark's menu. A refused turn-on puts the draft back and says why.

## T9. Sources without a webhook

Every provider today has one: GitHub and Linear webhooks, and Kaneo's per-source webhook (which the person sets up in Kaneo, and without it Kaneo's 15 minute reconcile is the fastest news). So nothing polls once a minute. A source with no webhook would need a per-minute read while a task is shepherded and open, and `taskShepherd.note` is where its result would go. Each Linear pull schedules a `note` for a comment only when it may change something: the email is new for that row, or the comment is still kept as `unnamed`.

## T10. Older clients and servers

A CLI against a server without the route says so and changes nothing. An older web ignores the unknown collection and cannot press Tell. The new functions live in `taskShepherd.ts`, and its table in `taskShepherdSchema.ts`, so `schema.ts` grew by two lines.
