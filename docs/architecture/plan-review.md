# Plan review rounds

An agent writes a plan to a file, runs `cast plan review <file>` and ends its turn. The person reads the plan on its page, writes notes on lines or blocks, and either approves it or sends the notes back. The agent edits the file and runs the command again: round 2 of the same plan, at the same address. A plan written in plan mode (ExitPlanMode) keeps its rounds the same way.

## P1. A light kind of decision

The card is a `session_decisions` row asked through `askCore`, marked with `plan_review: { plan_id, round, hash }`. It has two options, Approve (0) and Request changes (1), is blocking, and is pending at once: no published page, no reader agents (`ask` rejects the marker, so no other kind can carry it). The decisions queue, the phone, the notification and the wake-up all work on it as on any card. Other kinds keep every rule, and `planReview.test.ts` says so.

## P2. Rounds

`plan_rounds` holds one row per round: the text, its sha256 hash and the path. A row is written once and never changed. Asking again with the same text as the latest round adds no round (the command says so and exits). The plan's document shows the current text. Approval and the diff point at a round, so the diff view (step 4) reads `plan_rounds` and needs nothing more.

The page draws the round's own text, not the document's copy: `plans.webGet` answers `doc_content` from the latest round (for a plan from `cast plan review`, whose document is the file) and `doc_round_hash` with it. Approve names that hash, so what the person read is what is approved, whoever has edited the document's copy by hand since. Plan-mode plans keep the document's own text.

## P3. Approval is checked on the server

`answerPlanReview` is the only path that answers a plan review card. `planReviewRefusal` sits in `answerRefusal`, the chokepoint of every generic answer (`resolve`, `cast decide answer`, the dispatch rail, the stacks default), and refuses all of them except dismissal.

- A newer round exists: Approve on the old card is refused with `superseded` and names the new card. The page shows "Round N is out" and opens it.
- The hash the screen shows differs from the card's, or an Approve names none: refused with `stale`.
- Request changes with no note: refused with `no_notes`.
- The session ended or was killed: refused with `gone`.
- A second press or a second device returns `already_resolved`. The mutation is serializable, so the notes and the message are written once.

`cast plan review <file> --check` exits 0 only when the latest round has the file's current hash and was approved. An agent that edits the file after approval gets a non-zero exit and asks again.

## P4. Notes

`plan_notes` holds a note per client id: round, quote, body, block index, author, `sent_at`. The rail still writes to its local batch (`reviewComments["doc:<docId>"]`), and each write also goes to the server (`savePlanNotes`, `removePlanNotes`), so a note survives a reload and shows on the person's other devices (`lib/planReviewNotes.ts`). The server's notes come back into the batch through `useSyncPlanReview`. The batch is what the rail draws and the server's rows are what is sent, the same two homes the quote record has.

A comment on the whole plan is one note of a round with no quote (block index -1, the fixed client id `overview:<plan>:<round>`), one per person and round. It is saved as written, reaches the server and the other devices like any note, and counts for Request changes on its own. It goes first in the message and has no line.

**The press carries the window's notes.** `answerPlanReview` takes the notes the window holds with the press. The server saves them first, then composes and sends in the same mutation, so a note typed a second ago that never arrived is not lost. A note's `updated_at` is the time its writer stamped, and the newer text wins on both sides: the server ignores an older draft, and the window takes the server's text when it is newer and the note is not the one being edited here. Two devices that press are serialised, and the second gets `already_resolved`.

Request changes composes the message on the server: the comment on the whole plan, then every unsent note with its round, `file:line` and quote, oldest round first, then stamps them `sent_at`. Approve sends "Approved round N, start" and, when notes were unsent, "N notes to take along:" with the same lines, stamped once. A sent note never changes. Notes of an earlier round that were never sent ride along labelled with their round. A line is found by the words a quote shows (markdown stripped, a table row, a list item, a heading, a link), not by its source text.

A waiting plan's notes stay on its card: a plain message in the composer does not take them, on the web as on the phone (`isPlanNote`).

## P5. Who sees what

A round, its text and its notes are readable by whoever can read the session now (`canAccessConversation`, judged live, so a visibility change takes effect at once). `userMayRead` alone does not give the text. Writing notes and answering belong to whoever may answer that session's decisions today (`personMayResolve`) and the session's owner.

## P6. The command

The file must sit inside one of the folders the session's row recorded (git root, worktree, project path), after links are resolved, not the folder the shell happens to be in. The command asks the server for them first (`planReviewFolders`) and reads from the outermost one holding the file, and the server checks the same list again (`/tmp` and `/private/tmp` are one place). A session with no folder on record gets a refusal that says so. The file must be a regular file, not empty, free of NUL bytes and at most 200,000 bytes (`packages/shared/contracts/planReview.ts`). Each refusal has its own message. The server checks the same limits and that the session is the caller's.

## P7. Surfaces

- Web: the plan's page opens in Review mode when a card exists. The bottom bar (`PlanReviewBar`) shows the round and note count with Comment on the plan, Request changes and Approve, then one look per state: changes sent (the agent edits), approved, newer round out, dismissed by the person, taken back by the agent (its own words), session ended (shown before any press, from the row). Each look offers Open session. A press the server refused for good puts the card back and says it did not go through. One that waits in the outbox stays painted and goes out when it can.
- Decision cards on the web and the phone offer Open and go to the plan's page. The phone opens its native plan screen (`/plan/<id>`) and does not answer from there in this step.
- Plan mode: rounds are recorded on the server (`docs.create`), so older daemons get them too. Answering a plan-mode plan from the new bar is not built yet: its answer still goes to the waiting tool call through the card in the transcript.

## P7a. What the card does before the mark

`askCore` gets the mark as an argument, so the row is a plan review card from its first write. Everything it does before then, and why none of it can answer, share or merge a plan card: a role that hears first or an area owner is replaced by the card's own people (`addressed` is forced to the routed people when the mark is present), the stacks and the default option are refused by `planReviewRefusal`, the `existing` join matches only a card of the same plan, round and hash (`sameReviewCard`), readers are never asked, and the notification text is the question.

## P8. Deletion and access

`plan_rounds` and `plan_notes` are in account and session deletion (`deletionPlans.ts`), in the temporary-session cleanup (`conversationRows.ts`) and in `planRows`.
