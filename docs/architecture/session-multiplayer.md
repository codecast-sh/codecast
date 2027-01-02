# Multiplayer inside a session (ct-57531)

Two or more people in one session see each other's words before they land, send together, steer one queue, see where the others are reading, and take suggestions from people who may not send. Everything rides two existing rails: the composer presence row and the pending message row. A session with one person in it writes nothing new.

## Presence: `doc_presence`, doc id `compose:<conversationId>`

One row per person, written by `docSync.updatePresence` only while someone else is present (`hooks/useDocPresence.ts`; a link collaborator always announces). Besides `draft_text` the row now carries:

| field | written by | read by |
|---|---|---|
| `user_image` | server, from the user | faces everywhere (`PresenceAvatar`) |
| `can_send` | server, `canSendProductMessage` (the same gate a send checks) | ghost drafts: `false` makes the draft a suggestion |
| `anchor` `{message_id, offset}` | the client, at most twice a second, only when `hasCoPresent` | `ReadingMarks` in the scroll gutter |
| `claims` `[{user_id, text, at, how}]` | `docSync.claimDrafts` by whoever sent or took someone else's draft | that author's composer clears the claimed words and says who took them (`useJointComposer`) |

Surfaces reading presence: `CollabPresenceBar` (one-line strip, "Send together" button), `GhostDrafts` (each other person's full draft at the transcript tail, with accept buttons on suggestions), `ReadingMarks`. Only `useComposerPresence` broadcasts; the others use the read-only `usePresenceRows`.

## Joint turns: `shared/contracts/jointMessage.ts`

A turn written by several people is consecutive `<user-message from="Name">` parts, the same wrapper a single direct send uses, so the agent reads one instruction that names every author. `classify.ts` turns it into one `direct_user` bubble naming all authors and `JointParts` draws each part under its name.

- **Send together** (`lib/jointSend.ts`): the presence strip publishes others' drafts as candidates; the button or ⌘⌥↵ arms the composer, and `MessageInput`'s own submit folds them in (`takeJointSend`), so images, quotes and the pending row behave as for any send. The sender then writes claims (`how: "joint"`).
- A link collaborator's joint send goes through `sendSessionMessage` with `direct`; the server sends it as written only when each part naming someone else matches that person's live draft (`jointTurnVouched`), else wraps the whole body in the sender's name.

## Waiting messages: `pending_messages`

`getConversationPendingMessage.inflight` lists every message that has not reached the session, from every sender, in the order the session takes them (`queue_at ?? created_at`, `convex/lib/sessionQueue.ts`), with the author's name and face, for anyone who can read the session. The web reads it from `pendingMessageStatus[conv].inflight` (registered with `deepFields: ["inflight"]`: the engine skips nested arrays otherwise and a new row behind the same head never landed). Each is a transcript bubble with no line under it while it is on its way (ct-120649).

- **The composer never holds a message.** Every send, Enter or ⌘↵, is submitted at once. When the agent takes it depends on the agent (`shared/contracts/sendArrival.ts`): an idle one straight away, Claude mid-turn at its next tool call, and an agent that is compacting or does not read input mid-turn when the turn ends. "Queue for later" and the line above the composer (sd-462) were removed at Ashot's request on 2026-12-27.
- **Stop and send** (⇧Esc) is the one message held on purpose: a row with `status: "held", queued: true` that goes in once the turn has stopped (`stopAndSendForUser`, released by `releaseQueuedRows`). Held rows never count as late: the primary row skips them and `inFlightPending` ignores them, so no "unresponsive" banner or auto-resume.
- For tabs opened before the removal, `queueMessage` stays in `dispatch.ts` as an ordinary send, `sendSessionMessage` accepts `queue` and ignores it, and `reorderQueued`, `mergeQueued` and `releaseQueued` still work. Delete them once no client calls them (ct-121696).

## Testing with two people

`cast app as-user` only re-signs the desktop app. Two people in one Chrome: run a second origin (`127.0.0.1` beside `localhost`, separate storage), mint a session with `packages/convex/run.sh verification:mintSession '{"email":…}'`, set the two `__convexAuth*` localStorage keys, and join by share link. Background tabs stall timers and animation frames, so presence heartbeats and reading anchors lag there; a Web Worker clock calling `updatePresence` stands in during a test. Unit tests: `shared/contracts/jointMessage.test.ts`, `web/lib/jointSend.test.ts`, `web/store/__tests__/sharedQueueSync.test.ts`, `convex/pendingMessages.sharedQueue.test.ts`.
