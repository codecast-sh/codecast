# Plan review rounds

An agent writes a plan to a file, runs `cast plan review <file>` and ends its turn. The person reads the plan on its page, writes notes on lines or blocks, and either approves it or sends the notes back. The agent edits the file and runs the command again: round 2 of the same plan, at the same address. A plan written in plan mode (ExitPlanMode) keeps its rounds the same way.

## P1. A light kind of decision

The card is a `session_decisions` row asked through `askCore`, marked with `plan_review: { plan_id, round, hash }`. It has two options, Approve (0) and Request changes (1), is blocking, and is pending at once: no published page, no reader agents (`ask` rejects the marker, so no other kind can carry it). The decisions queue, the phone, the notification and the wake-up all work on it as on any card. Other kinds keep every rule, and `planReview.test.ts` says so.

## P2. Rounds

`plan_rounds` holds one row per round: the text, its sha256 hash and the path. A row is written once and never changed. Asking again with the same text as the latest round adds no round (the command says so and exits). The plan's document shows the current text. Approval and the diff point at a round, so the diff view (step 4) reads `plan_rounds` and needs nothing more.

## P3. Approval is checked on the server

`answerPlanReview` is the only path that answers a plan review card. `planReviewRefusal` sits in `answerRefusal`, the chokepoint of every generic answer (`resolve`, `cast decide answer`, the dispatch rail, the stacks default), and refuses all of them except dismissal.

- A newer round exists: Approve on the old card is refused with `superseded` and names the new card. The page shows "Round N is out" and opens it.
- The hash the screen shows differs from the card's: refused with `stale`.
- Request changes with no note: refused with `no_notes`.
- The session ended or was killed: refused with `gone`.
- A second press or a second device returns `already_resolved`. The mutation is serializable, so the notes and the message are written once.

`cast plan review <file> --check` exits 0 only when the latest round has the file's current hash and was approved. An agent that edits the file after approval gets a non-zero exit and asks again.

## P4. Notes

`plan_notes` holds a note per client id: round, quote, body, block index, author, `sent_at`. The rail still writes to its local batch (`reviewComments["doc:<docId>"]`), and each write also goes to the server (`savePlanNotes`, `removePlanNotes`), so a note survives a reload and shows on the person's other devices (`lib/planReviewNotes.ts`). The server's notes come back into the batch through `useSyncPlanReview`. The batch is what the rail draws and the server's rows are what is sent, the same two homes the quote record has.

Request changes composes the message on the server: every unsent note with its round, `file:line` and quote, oldest round first, then stamps them `sent_at`. A sent note never changes. Notes of an earlier round that were never sent ride along labelled with their round.

## P5. Who sees what

A round, its text and its notes are readable by whoever can read the session now (`canAccessConversation`, judged live, so a visibility change takes effect at once). `userMayRead` alone does not give the text. Writing notes and answering belong to whoever may answer that session's decisions today (`personMayResolve`) and the session's owner.

## P6. The command

The file must sit inside the session's folder after links are resolved, be a regular file, not empty, free of NUL bytes and at most 200,000 bytes (`packages/shared/contracts/planReview.ts`). Each refusal has its own message. The server checks the same limits and that the session is the caller's.

## P7. Surfaces

- Web: the plan's page opens in Review mode when a card exists. The bottom bar (`PlanReviewBar`) shows the round and note count with Request changes and Approve, then one look per state: changes sent (the agent edits), approved, newer round out, session ended. Each look that waits on something offers Open session.
- Decision cards on the web and the phone offer Open and go to the plan's page. The phone opens its native plan screen (`/plan/<id>`) and does not answer from there in this step.
- Plan mode: rounds are recorded on the server (`docs.create`), so older daemons get them too. Answering a plan-mode plan from the new bar is not built yet: its answer still goes to the waiting tool call through the card in the transcript.

## P8. Deletion and access

`plan_rounds` and `plan_notes` are in account and session deletion (`deletionPlans.ts`), in the temporary-session cleanup (`conversationRows.ts`) and in `planRows`.
