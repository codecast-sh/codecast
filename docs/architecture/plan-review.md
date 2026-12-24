# Plan review rounds

An agent writes a plan to a file, runs `cast plan review <file>` and ends its turn. The person reads the plan on its page, writes notes on lines or blocks, and either approves it or sends the notes back. The agent edits the file and runs the command again: round 2 of the same plan, at the same address. A plan written in plan mode (ExitPlanMode) keeps its rounds the same way.

## P1. A light kind of decision

The card is a `session_decisions` row asked through `askCore`, marked with `plan_review: { plan_id, round, hash }`. It has two options, Approve (0) and Request changes (1), is blocking, and is pending at once: no published page, no reader agents (`ask` rejects the marker, so no other kind can carry it). The decisions queue, the phone, the notification and the wake-up all work on it as on any card. Other kinds keep every rule, and `planReview.test.ts` says so.

## P2. Rounds

`plan_rounds` holds one row per round: the plan, the session, the round number, the path and `version_id`, a pointer at a row of `plan_versions` (the plan version history, `plan-mode-versions.md`). A round keeps no text and no hash of its own: the text and its sha256 hash are the version row's, which is written once and never changed. Asking to review a file writes the file's text as an `agent` version row of the plan's document through the same `insertPlanVersion` that `docs.create` uses, or reuses the newest row of that document with the same hash (and the same plan), and the round points at it. A row of text a person typed in the app before the round replaces it stays an `edit` row, as in the version history. Asking again with the same text as the latest round adds no round (the command says so and exits). The plan's document shows the current text. Approval and the diff point at a round, so the diff view (step 4) reads a round and its version and needs nothing more.

A plan saved from plan mode (`docs.create` with `source: plan_mode`) is a round too, but only when its call named an id and a time: that call wrote a version row and the round points at it. A save whose call names none holds no row, so it makes no round (a round with no text to point at would be nothing). A late call, which the history stores but does not show, and a call whose id is already held make no round either.

The page draws the round's own text, not the document's copy, but only while somebody is revising the plan. One rule says when: `planUnderRevision` (`packages/shared/contracts/planReview.ts`) is true while the card waits, after changes were sent, and after the person dismissed it. Then `plans.webGet` answers `doc_content` from the latest round (for a plan from `cast plan review`, whose document is the file) and `doc_round_hash` with it, the docs page of the same document (`docs.webGet`, `taskMining.webGetDocDetail`) draws the same text, and both pages are read only: no Edit toggle, and Review mode draws the round. The phone's plan screen reads `plans.webGet` and so follows the rule too, and it has no editor. When nobody revises (approved, taken back by the agent, session ended) the plan is an ordinary plan again: the page draws the document, an edit made by hand shows, and Edit comes back. The server and both pages read the same function, so a hand edit never seems to vanish while the page says it is read only.

A new round replaces the document's text with the file's (`askPlanReview` writes it through `docs.create`). An edit made by hand after approval is therefore gone from the document when the agent asks again. The earlier text is still in its version row (the round's `version_id`), and the diff view reads it there.

A round is read by the people who can read its session (`mayReadRounds`), and its text by the plan's readers too, because the text is a version row of the plan (`mayReadRoundText`: both must agree, the stricter wins). A teammate with summary access to the session reads no round, and a person who can read the session but not the plan sees the round without its text. A round whose version row is gone (the plan was deleted by hand, for instance) draws no text, and a press on its card is refused as `stale`: the answer checks the hash of the round's version on the server, and a version that belongs to another plan is no text at all.

Approve and Request changes name the hash the page shows, and nothing else. Until the page holds the round's hash, both buttons stay off ("Loading the round"), and the press has no fallback to the card's own hash. A cached plan row without `doc_round_hash` is replaced by the open page's live `webGet` feed, which always sends the field (null when there is none), so an old hash cannot linger.

## P3. Approval is checked on the server

`answerPlanReview` is the only path that answers a plan review card. `planReviewRefusal` sits in `answerRefusal`, the chokepoint of every generic answer (`resolve`, `cast decide answer`, the dispatch rail, the stacks default), and refuses all of them except dismissal.

- A newer round exists: Approve on the old card is refused with `superseded` and names the new card. The page shows "Round N is out" and opens it.
- The hash the screen shows differs from the card's, or a press names none: refused with `stale`. The web never sends a press without the hash on its page.
- Request changes with no note of the presser's own that the server would take (a quote or words): refused with `no_notes`. The bar shows its own notice for it ("Write a note first") and gives the notes back. Request changes is on only while at least one such note is in the rail, and a picture or a blank note is none.
- The session ended or was killed: refused with `gone`.
- A second press or a second device returns `already_resolved`. The mutation is serializable, so the notes and the message are written once.

`cast plan review <file> --check` exits 0 only when the latest round has the file's current hash and was approved, and the plan's page still holds that text. An agent that edits the file after approval gets a non-zero exit and asks again.

**Asking again judges before it writes.** The command finds the plan by its file first. A round that waits, or was approved, replaces nothing: the page keeps what is on it. A text sent back for changes is refused as before. Only a changed file goes on to write (a new round). The page of a plan that waits or is revised is read only, so only an approved plan can hold words a person wrote on it afterwards. When the page differs from the approved round's text (`page_edited`), the answer says so, `--check` exits 1, and the command's output tells the agent not to start: read the page (`cast plan show <plan> --json`, `doc_content`), edit the file to match what it will build, and ask again. The person's text is also kept when the new round replaces it, as a version of the plan's history (`edit` row).

## P4. Notes

`plan_notes` holds a note per client id: round, quote, body, block index, author, `sent_at`. A note knows the round it was written on from the moment it is written (`round` on the rail's item) and keeps it: it goes to the server, and into the press, under that round, however many rounds opened since. A comment on the whole plan of an earlier round that was never sent stays in the bar with its round (`EarlierPlanComments`) and goes with the next press named with its round. A client that kept a comment from before notes carried a round reads the round from its id. The rail still writes to its local batch (`reviewComments["doc:<docId>"]`), and each write also goes to the server (`savePlanNotes`, `removePlanNotes`), so a note survives a reload and shows on the person's other devices (`lib/planReviewNotes.ts`). The server's notes come back into the batch through `useSyncPlanReview`. The batch is what the rail draws and the server's rows are what is sent, the same two homes the quote record has.

A comment on the whole plan is one note of a round with no quote (block index -1, the fixed client id `overview:<plan>:<round>`), one per person and round. It is saved as written, reaches the server and the other devices like any note, and counts for Request changes on its own. It goes first in the message and has no line.

**The press sends the presser's own notes.** Notes belong to their author. A press sends only the notes whose `author_id` is the presser's. Another person's unsent notes stay theirs and wait for their own press, and `no_notes` counts only the presser's. `planReviewState` (`planReviewFor`) answers the viewer's own unsent notes and every sent one, so nobody sees another person's unsent words.

**The press carries the window's notes.** `answerPlanReview` takes the notes the window holds with the press. The server saves them first, then composes and sends in the same mutation, so a note typed a second ago that never arrived is not lost. Two devices that press are serialised, and the second gets `already_resolved`.

**Two windows of one person, without trusting clocks.** Each window has a writer id. The server keeps a `rev` on every note (up by one with each accepted text) and the writer of the current text. A save says its writer, its own `updated_at` and the `rev` it was built on.

- Same writer (or no writer, an older client): the newer `updated_at` wins, as before.
- Another writer: accepted when the save was built on the current `rev`. Otherwise both texts are kept. The incoming text becomes a note of its own beside the first, with the same quote and a client id derived from the first (`<id>~<writer>`), so a repeated delivery makes no second copy. A text equal to one already held is never copied.
- A save that reaches a note already sent: the same words change nothing. Other words become a new unsent note by the same derivation. A delete of a sent note does nothing, because a sent note never changes.
- The window takes the server's text when its `rev` is higher and nothing of its own is on its way (`dirty`) and the note is not being typed in. A text still on its way stays, and is taken only once the server holds it as a note of its own. A client that sends none of this behaves as before.

**An edit during a press is not dropped.** The press takes the notes out of the rail in the same paint (`lib/planReviewPress.ts`) and sends them in its own arguments. A press the server refuses, one another device won (`already_resolved`) and one that can never land put them back as they were written. A press waiting in the outbox keeps them out, because it carries them and the server keeps its copies, and they leave for good when it lands. An edit that reaches a note after it was sent becomes a new unsent note by the rule above.

Request changes composes the message on the server: the comment on the whole plan, then every unsent note with its round, `file:line` and quote, oldest round first, then stamps them `sent_at`. Approve sends "Approved round N, start" and, when notes were unsent, "N notes to take along:" with the same lines, stamped once. A sent note never changes. Notes of an earlier round that were never sent ride along labelled with their round. A line is found by comparing the quote with whole blocks of the text (a paragraph with its hard wraps joined, a list item, a heading, a quote, a table row, a fenced block, with their markers and inline marks off). An equal block beats one that merely contains the quote, and a quote that fits more than one block equally gets no line, so a note never points at the wrong paragraph.

A waiting plan's notes stay on its card: a plain message in the composer does not take them, on the web as on the phone (`isPlanNote`). The docs page of a plan under review shows the same review bar as the plan's page (`usePlanDocReview`, the same round text and hash), so the notes written there are answered there. No generic path deletes the server's copies of a plan's notes: a bulk clear of the batch (`clearReviewComments`, which the generic document bar ends with) drops no record, and only a person's own delete of a note does.

**Room for notes is one person's.** A person keeps at most 500 unsent notes on a plan (`PLAN_UNSENT_NOTES_MAX`). Notes already sent, and other people's, take none of it, and a press that sends the notes gives it back. A save, or a press, that carries a new note past the limit is told so in words: the save's result says how many were not saved (`over`) and the bar says "N notes were not saved: a plan keeps at most 500 unsent notes of one person. Delete N notes, then try again" as soon as the server holds all it keeps for the person. A press that cannot carry every note refuses with `too_many`, or with `not_taken` for a note of a round that is not open or one that is not valid, and sends nothing: an answer without the notes the person wrote is not the answer they gave. The page puts the notes back and says it. A save carries at most 100 notes, and a client sends more in several saves. What one call reads is the person's own unsent notes by index (`by_plan_author_sent`) and the newest 200 sent notes of the plan (`by_plan_sent`), never every note of the plan, so a plan after many rounds costs what the person wrote.

## P5. Who sees what

A round and its notes are readable by whoever can read the session now (`canAccessConversation`, judged live, so a visibility change takes effect at once), its text also by whoever can read the plan (`canAccessPlan`). `userMayRead` alone does not give the text. A round never deletes a version row: deleting the session takes its rounds and its versions together (`purgeConversationRows`), deleting the doc takes its versions, and the account and team deletions take both through their existing plans. Notes that are not yet sent are the author's alone. Writing notes and answering belong to whoever may answer that session's decisions today (`personMayResolve`) and the session's owner.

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
