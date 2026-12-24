# Plan mode versions

Every ExitPlanMode of a session is a version of one plan. The first save makes the plan and its doc, each later one replaces the doc's text through the same key. The server decides what is new, what is shown and what is kept. A machine's cache only saves requests, so losing it, or running a second daemon, loses nothing.

## What the CLI sends

`packages/cli/src/planMode/versions.ts` sends each version to `docs.create` with `source: "plan_mode"`, the conversation's key as `source_file` (`exitplan/<conversation>/`), and two more fields: `tool_use_id`, the ExitPlanMode tool call's own id (`toolu_...`, the same in every copy of a transcript), and `called_at`, the time of that call from the transcript entry. The ingest reads both from the entry (`workers/ingestJobs.ts`), the boot sweep from each transcript line.

A call that names no id or no time (an older CLI, or a block the transcript gives no id) replaces the doc's text and holds no row of its own, but the text it replaces is still kept when no row holds it. A newer CLI asking an older server gets an argument error, leaves the two fields out for the rest of the run and asks again.

## What the server keeps

`plan_versions` (`packages/convex/convex/planVersionsSchema.ts`), one row per version, never changed:

- `agent` row: the text, its sha-256, `tool_use_id`, `called_at`, the person (`user_id`), the session (`conversation_id`, `session_id`), the `doc_id` and the `plan_id`.
- `edit` row: text a person typed into the doc, kept as it was before an agent version replaced it. Text no row holds (an older CLI's) is kept the same way.

## What the server decides (`docs.create`, `lib/docBody.ts`)

| Case | Answer |
| --- | --- |
| The id is held for this person, by any session | Nothing changes. The answer carries `held: true`. |
| An agent version with a call time not after the newest one held for the doc | Stored, never shown: the doc and the plan's title stay, `shown: false`. |
| A newer version over text no row holds | The text is kept as an `edit` row, then replaced. |
| The doc is archived | Nothing is written. `gone: true`. |
| The doc is deleted, and a `plan_mode` plan of the conversation exists | No new doc and no second plan. `gone: true`. |

An update answers with `plan_short_id`, so a CLI without its cache still names the plan on the tasks it makes. `gone` stops the CLI's saves for that conversation (`PlanDocGoneError`).

## Who reads a row

`docs.planVersions` (by `plan_id` or `doc_id`) returns rows newest call first. A row is read by the readers of its plan (`canAccessPlan`), so a session made private hides its versions from the team along with the plan. A doc id alone needs `canAccessDoc` and still hides rows whose plan the person cannot read.

## What deletes a row

- the account (`accountDelete.ts`, by `user_id`)
- the session (`lib/conversationRows.ts`, by `conversation_id`), which both session deletes use
- a whole team (`lib/deletionPlans.ts`), under its docs and under its plans
- the doc (`docs.remove`). The plan row stays, and is how the server knows the plan existed.

## What the cache does

`plan-mode-cache.json` (`planMode/state.ts`) holds the ids handled per conversation, the plan's short id, and a version waiting for a retry. It skips what the server would ignore: an id already handled, and an id another conversation on the machine handled first (a fork's copy of its parent). It also sends one version per read: of several new blocks only the newest goes, and a block older than one already handled does not. A version in between, which nobody saw in the app, is therefore not a row.

- A version given up after its retries, or failed in the boot sweep, flags the conversation `unsaved` with the failed version's id. Only a save of that version clears the flag, so an older version read from another file of the conversation leaves it.
- The boot sweep reads every file of a conversation it did not know when it started (a session id change leaves two), since the server shows the newest call whichever file is read first.
- A refused token is looked at again every two minutes, ten times. Then the conversation is flagged and the next start tries again.
