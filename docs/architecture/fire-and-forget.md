# Fire and forget

A person hands a session a change and never sees that session again unless it needs them. The session makes the change, proves it, ships it through the repository's default flow, waits until production carries it, validates it in production, and pins done (staying hidden unless it blocks or asks).

## Starting one

- **The app.** The new-session composer (the Ctrl+N popup, a docked composer, the new-session page) has a **ship it** switch beside **new project**. With it on, the send starts the request fire and forget, the composer closes (the page clears), and a toast says it is shipping, with Watch for anyone who wants to look. Pictures in the composer ride the first turn. A refused start reopens a composer on the same words.
- **A task.** The caret beside a task's Start button, and the palette's Start agent run on one task, open that composer bound to the task (`lib/taskCompose.ts`), so ship it is one click away there too.
- **The CLI.** `cast spawn --ship "<request>"` makes the same start.

The composer's start is the composer's own create (`createOptionsFromStub` in `store/inboxStore.ts`, the same options the ordinary send uses), as a fresh session, so every pick on the screen holds: who sees it (Hidden stays private), the machine (a wake-on-use host parks it there), the task, priority and project it starts linked to, a new project, the worktree, stable context and agent definition. The blank stays as it is, as after a send to a role. The server's `createSession` (`convex/dispatch.ts`) creates the row as usual, queues the request with the fire-and-forget brief (`@codecast/shared/contracts/fireAndForget.ts`, which ends with the brief every unattended session gets) as no person's send, then stamps `fire_and_forget`, `unattended` and the birth hide (`spawn.ts` `markFireAndForget`). `cast spawn --ship` reaches `createSessionFromCli` with `fire_and_forget` and does the same.

## Out of sight

The row is born with the hide a Close leaves when a machine wakes a closed session: `inbox_closed_at` equal to `inbox_stashed_at`, with `inbox_stash_hidden` (closedSession `isClosedHidden`). Every rule that already governs a closed session applies, with one difference:

| Event | An ordinary closed session | A fire-and-forget session |
| --- | --- | --- |
| Trigger, flow run or another session writes to it | stays hidden | stays hidden |
| Pins `done` | comes back | **stays hidden** (`closeReturnsOnDone`) |
| Pins `blocked` | comes back | comes back |
| Stalls: a permission prompt, an open question, a dead process | comes back | comes back |
| Ends a turn with no pin | comes back at the settle | comes back only when the settle classifier reads the turn as asking |
| A person writes to it | comes back | comes back |

While the birth hide holds (closedSession `isFireAndForgetHidden`), the inbox projection files the row in the `hidden` bucket, so it is in no list, the stashed and retired lists included, running or retired. Anything that brings it back clears the stash, and from then on it lists like any session. A person's own stash or close stamps anew, so it never reads as the birth hide: the birth hide carries the row's own `started_at`, which is written once.

## Shipping

The session runs `cast flow run`. In codecast the default change flow lands on main, deploys Convex at Land and waits at Deploy until every touched target is live; at `Live` (`keep_subject=true`), the run keeps its subject and wakes it to monitor and validate the change in production before pinning `done` (a fire-and-forget session stays hidden on `done`). Flows whose exit does not set `keep_subject` still retire their subject (`workflow/runner.ts` `retireSubject`), and the server's retire-on-live pass (`retireOnLive.ts`, behind the team's `retire_on_live` flag) covers a change that shipped another way when the session is already done at deploy time. A failed run's end message wakes the session; if it cannot fix the cause it pins blocked and comes back to its person.

Where a repository's flow stops before production, the brief tells the session to take the change the rest of the way the repository's instructions describe, or, where they reserve production for a person, to end once merged and say so.

union-mobile works the same way today. Its main deploys production by itself once Union's CI passes (`policy = "auto"` in its `.codecast/deploy.toml`, since 2026-12-14, ct-110401), so a Union fire-and-forget session waits until production is live, as a codecast one does.
