# Issue sync: Linear, GitHub and Kaneo issues as tasks

A task can be backed by a Linear issue, a GitHub issue or a Kaneo task. The task is the
codecast citizen: it has a short id, a workspace, a board column, sessions and
comments like every other task. The issue is its twin on the provider. Changes
on either side land on the other. This doc is the contract for the data model,
the sync engine, the conflict policy and the echo guards.

Sections are numbered (S1, S2, ...) so code can reference them.

## S1. Data model

### S1.1 `tasks.external` (optional object)

```ts
external: {
  provider: "linear" | "github",
  id: string,            // provider primary id: Linear issue uuid, GitHub issue node_id
  identifier: string,    // human identifier: "LIN-123" or "owner/repo#482"
  url: string,           // canonical html url
  number?: number,       // GitHub issue number
  repo?: string,         // GitHub "owner/repo"
  team_key?: string,     // Linear team key ("LIN")
  team_id?: string,      // Linear team uuid
  project_id?: string,   // Linear project uuid
  parent_issue_id?: string, // the parent issue's provider id (Linear sub-issues), S2
  source_id?: Id<"issue_sync_sources">,
  remote_updated_at: number,   // provider updatedAt of the last inbound we applied
  synced_at: number,           // when we last touched the provider in either direction
  field_ts?: Record<string, number>, // S3: last LOCAL write time per synced field
  held_fields?: string[],      // S5: fields edited while the task was outside its issue's workspace
  assignee_label?: string,     // provider assignee display when unmapped to a user
  state_name?: string,         // provider state name as last seen (Linear only)
  last_error?: string,
}
```

Index on tasks: `by_external ["external.provider", "external.id"]`.

`external` is server authored. Clients never write it optimistically, so the
store's field protection never has to reconcile it. It rides the sync log like
any other task field.

### S1.2 `task_comments.external` (optional object)

```ts
external: { provider: "linear" | "github", id: string, url?: string, author?: string }
```

Index: `by_external ["external.provider", "external.id"]`. A comment with
`external` set was either pulled from the provider or pushed to it and got
its provider id back.

### S1.3 `issue_sync_sources`

One row per imported container: a Linear project, a Linear team, or a GitHub
repo. It maps to exactly one codecast project and holds the delegation
convention.

```ts
{
  provider: "linear" | "github",
  kind: "linear_project" | "linear_team" | "github_repo",
  external_id: string,        // Linear uuid or GitHub "owner/repo"
  external_key?: string,      // Linear team key when known
  name: string,
  url?: string,
  project_id: Id<"projects">,
  user_id: Id<"users">,       // who set it up; owner of imported tasks
  team_id?: Id<"teams">,      // routing
  workspace: string,          // access, via computeWorkspaceKey
  status: "active" | "paused" | "error",
  last_synced_at?: number,
  last_webhook_at?: number,
  last_error?: string,
  // delegation: which provider side signal means "hand this to an agent"
  delegate_label?: string,        // default "agent"
  delegate_assignee?: string,     // Linear user id, email or display name; GitHub login: means "agent"
  auto_spawn: boolean,            // spawn a session when the signal appears
  push_new_tasks: boolean,        // tasks created in the project are created on the provider, when they are filed in the source's workspace
  spawn_isolated?: boolean,       // false turns auto-spawn worktrees off; unset means on
  spawn_device?: string,          // device id auto-spawn starts on
  spawn_definition?: string,      // agent definition name auto-spawn runs as
  created_at: number, updated_at: number,
}
```

Indexes: `by_project`, `by_provider_external ["provider", "external_id"]`,
`by_workspace`, `by_team_id`, `by_status`.

Access follows the workspace rules: `workspace` is the access key, `team_id`
is routing, reads go through the same predicate as tasks. `addSource`
defaults `team_id` to the actor's active team when neither the request nor
the chosen project names one. A teamless actor may still add a source when
they hold a personal connection that reaches it (S1.6); otherwise the row
could never find a token and is refused.

### S1.6 Connection scope

A connection is a credential owned by exactly one workspace: a team
(`team_id`) or a person (`scope_user_id`). Every connection table carries
that pair: `app_installations` (Linear, Notion, and the token connectors in
`tokenConnectors.ts`), `slack_installations`,
`github_app_installations`; `google_installations` is personal only. The
shared catalog (`appDescriptors.ts`) says which scopes each connector takes.

The Linear connector installs as the app (`actor=app`) with the scopes
`read`, `write`, `comments:create` and `app:assignable`; the last is what lets
people pick the Codecast app as an issue's delegate. At connect it also reads
`viewer { id }`, the app's own Linear user id in that workspace, and stores it
as optional `app_user_id` on the `app_installations` row. A reconnect stages
the id in `pending_replacement` with the rest of the new grant and promotes it
on confirm. A connection made before `app:assignable` was requested has
neither the capability nor an `app_user_id` until it is reconnected.

A team connection serves the team's members inside the team. A personal
connection follows its owner into every workspace they work in. Every
credential resolver applies one rule, team first, then the acting user:
`oauthConnectors.connectionForWork` / `getFreshAccessToken` for Linear, and
`githubApp.getInstallationForRepoInTeam` then `getPersonalInstallationForRepo`
inside `issueSync.tokenFor` for GitHub. A source stores the acting user
(`user_id`) beside its team for exactly this reason.

Routing. A webhook carries no "where" beyond the repository, so an
installation routes by one rule (`githubApp.routingTeamForInstallation`): a
team install to its team; a personal install to wherever its owner is
working now, their active team with a live membership
(`lib/access.activeTeamMembershipFor`). PR and commit rows, PR triggers
(`githubWebhooks.resolveTeamForRepository`) and repository browsing
(`repos.ts`, which stamps cached rows with a team) all run through the
owner's grant in that team. Switching teams moves where NEW activity lands;
leaving the team ends it; an owner in no team routes nowhere and the install
serves only their own imports and pushes. A team-visible session on the
PR's branch still donates its team first. GitHub allows one install per
account, so an org already installed for a team is refused as a personal
install rather than moved (`storeInstallation`).

Revoke rules: a team Linear or Notion connection by any member, a team GitHub
installation by a team admin, a personal connection of any provider by its
owner alone (`githubApp.requireInstallationRevoker`). Slack has no
server-side uninstall at either scope.

### S1.4 `linear_webhook_events`

Same shape and role as `github_webhook_events`: `delivery_id` (Linear
`webhookId` + `webhookTimestamp`), `event_type` (Issue, Comment, IssueLabel),
`action` (create, update, remove), `payload`, `processed`, `created_at`.
Index `by_delivery_id`, `by_processed`. Dedupe on delivery id makes inbound
idempotent under provider retries.

### S1.5 Health stamps on connections

`app_installations` (Linear) and `github_app_installations` gain optional
`last_webhook_at`, `last_sync_at`, `last_error`. The integrations page reads
them as health.

## S2. Field mapping

| codecast              | Linear                                   | GitHub                                |
|-----------------------|------------------------------------------|---------------------------------------|
| title                 | title                                    | title                                 |
| description           | description (markdown)                   | body (markdown)                       |
| status (category)     | state.type: triage,backlog -> backlog; unstarted -> open; started -> in_progress; completed -> done; canceled, duplicate -> dropped. Team states named like "review" under started -> in_review | open -> open; closed+not_planned -> dropped; any other closed -> done (`githubStatusFor`) |
| priority              | 0 none, 1 urgent, 2 high, 3 medium, 4 low | not synced (GitHub has none)          |
| assignee              | assignee.email -> users.email / alternate_emails | assignees[0].login -> users.github_username |
| (delegation signals)  | assignee.id (`assignee_id`), delegate.id (`delegate_id`); webhooks send `assigneeId`, `delegateId` | not read |
| labels                | labels[].name                            | labels[].name                         |
| parent_id (subtask)   | parentId (sub-issue), both ways          | not synced                            |
| comments              | comments (markdown, user)                | issue comments                        |

Outbound status uses the reverse map. For Linear the target state is the
first workflow state of the team whose `type` matches; if the team has a
state whose name matches our custom status name that wins.

Unmapped assignee: keep our `assignee` unset, store the display in
`external.assignee_label`. Outbound assignee only when the user maps to a
provider user (Linear by any of the user's addresses, `email` and
`alternate_emails`; GitHub by login); otherwise skip the field.

Sub-issues are subtasks. Inbound, `external.parent_issue_id` records the
issue's parent and `applyRemote` puts the task under the task that mirrors it,
through `tasks.resolveParentTask` (the gate `cast task create --parent`
uses), so a provider edit can no more make a cycle or exceed the depth cap
than a person can; a refused link is logged and skipped. A parent we do not
hold yet is retried once the pull finishes its pages (`pullSource`), and a
webhook that beat its parent's is caught by the next reconcile. The provider
detaching a sub-issue clears our `parent_id`; `field_ts.parent_id` lets a
newer local reparent win (S3). Outbound, `parent_id` is a synced field: a
task born under a parent with a Linear twin is created with `parentId`, a
reparent pushes the new parent's issue id, a detach pushes `parentId: null`,
and a parent with no twin on the provider pushes nothing.

Unassign flows both ways. Inbound: the provider going from someone (the
`assignee_label` recorded on the last inbound) to nobody clears our assignee,
unless ours is an agent seat (`agent:`), which the provider never held.
Nobody on the provider with nobody recorded before is not an unassign, so a
codecast-only assignment survives. Outbound: a task whose assignee was
cleared unassigns the issue; a task handed to an agent seat pushes nothing
and leaves the provider's human in place.

## S3. Conflict policy: last writer wins per field, by provider clock

Every inbound event carries the provider's `updatedAt` (Linear) or
`updated_at` (GitHub). Every outbound write stamps
`external.field_ts[field] = Date.now()` for each field it pushed.

An inbound field is applied only if `remote_updated_at_of_event >=
external.field_ts[field]` (missing field_ts means apply). This keeps a local
edit that has not yet reached the provider from being clobbered by a stale
event that was already in flight, and lets a genuinely newer provider edit
win. Provider clocks and ours differ by at most seconds; ties go to the
provider because the provider's value is what everyone else sees.

Fields are compared before writing. An inbound event whose mapped values
equal the task's current values is a no-op: no patch, no history row, no
outbound. This single rule is what makes the loop terminate (S4). No-op
means no write at all: `external` is compared on its facts (everything but
`synced_at`, `remote_updated_at` and `field_ts`), so a reconcile that finds
the same issue again does not bump `updated_at` or push the row through the
sync log. `external.last_error` is the last push's verdict and only the next
push clears it; an inbound never does.

GitHub's events can arrive out of order: sent again by hand, or held back
while the backend was full. One older than `external.remote_updated_at` moves
no field and starts no session, but is still told (its feed row and trigger).
So that this holds, a GitHub event that changes no fact but is newer writes its
time to `external`, without moving the task's `updated_at`. A comment keeps the
time of its text the same way (`task_comments.external.updated_at`).

A field in `external.held_fields` (S5) is ours until it is sent: no inbound
event or reconcile writes it, whatever its time. The other fields, and inbound
comments, keep following the issue.

## S4. Echo and loop prevention

![Inbound webhooks and the 15 minute reconcile go through applyRemote, which never pushes; local edits go through patchTask, which schedules pushTask; the echo of our own push writes nothing](../diagrams/issue-sync-loop.svg)

1. Inbound never calls outbound. Inbound handlers write through
   `issueSync.applyRemote` (internal mutation) which patches the task directly
   and does not schedule `pushTask`. Our own writes of a synced field all go
   through `lib/taskWrite.patchTask`, which patches and schedules `pushTask`
   for the fields that moved; comments and new tasks schedule from
   `tasks.ts`. `taskWrite.guard.test.ts` reads the source and fails on a raw
   `ctx.db.patch` of a synced field on a task, because the cascade close, the
   parent roll-up, the batch mutations, the retry and the workflow runner
   each once patched status or assignee raw and left the provider behind.
2. Outbound causes a webhook back. That webhook maps to values equal to ours
   (S3 no-op) and stops.
3. GitHub: events whose `sender.type === "Bot"` and login matches our app
   (`codecast-sh[bot]`) are dropped at ingest.
4. Comments: outbound comment creation returns the provider comment id and
   patches it onto our `task_comments.external`. Inbound comment with a known
   external id is skipped. If the id is unknown but a comment with identical
   text and no external id was written in the last 5 minutes, that row is
   linked instead of duplicated (covers the webhook beating the patch).
5. Dedupe by delivery id on both providers.
6. Reconcile pulls (S6) use the same `applyRemote` path so they are as safe as
   webhooks.

## S5. Outbound

`issueSync.pushTask` (internal action) takes `{ task_id, fields: string[] }`,
loads the task and its connection, and issues one provider write per call:

- Linear: GraphQL `issueUpdate(id, input)` with the mapped subset; labels
  resolved to ids against the team's labels AND the workspace's (team null),
  label groups excluded, and created with `issueLabelCreate` when missing.
  A workspace may forbid the app actor from creating team labels ("You are
  not allowed to create labels in this team"): such a label is left off the
  push, the rest of the write still lands, `external.last_error` names the
  labels kept off, and a `task_history` row (`sync_refused`, field `labels`)
  keeps the record after the provider's set wins on the next inbound (S3).
  Assignee resolved by any of the user's addresses via
  `users(filter: { email: { in } })`; a cleared assignee pushes
  `assigneeId: null`. Errors carry Linear's `userPresentableMessage`
  (`linearApi.LinearGraphqlError`), not its terse `message`.
- GitHub: `PATCH /repos/{repo}/issues/{n}` with title, body, state,
  state_reason, labels, assignees.

A push follows the task's workspace. Every push asks one check where it reads
the content (`lib/issueSyncAccess.taskMaySync`): the task's `workspace` must be
its source's, or, when it has no source, that of the connection the push would
go through: the team's key for a team's connection, the owner's for a personal
one. `team_id` only routes, so it never decides this. A missing or unknown
workspace, or no connection, is a no.

- A new task is not created at the provider, and a comment is skipped. Neither
  is queued, so nothing is replayed later.
- A field push is held: the names of its fields, never their values, go to
  `external.held_fields` (`issuePush.hold`), and inbound leaves them alone (S3).
- When the task's workspace changes (`lib/access.tasksMoved`, from a session's
  visibility and from the `teamScopeSweep` repair) and it is back where it
  syncs, `issuePush.resume` pushes the held fields once, as they stand then.
  Ours wins over what the provider did to them meanwhile.
- A completed push takes its fields off the list. One that fails leaves them,
  and the next push of the task carries them too.

`issueSync.pushComment` posts one comment (`commentCreate` or
`POST /issues/{n}/comments`) and writes the id back.

Both write `external.synced_at`, `external.field_ts`, and `last_error` on
failure. Failures are logged, and Linear and GitHub never retry them: the 15
minute reconcile (S6) is the retry. Kaneo retries a rate limit or a server
error a few times (S13).

Tokens: Linear via `oauthConnectors.getFreshAccessToken` (team first, then
the source's acting user), which
refreshes the 24 hour access token ahead of `access_expires_at` and stores
the rotated refresh token in the same write; a refused refresh lands on the
connection's `last_error` and parks the source with a "reconnect" message.
The protocol lives in `convex/lib/tokenRefresh.ts` and serves every
connector that stores a refresh token (Linear and Notion through
`oauthConnectors`, Gmail through `googleOAuth`, which caches the access
token with its expiry for the same reason).
The refresh is single flight: a caller claims a lease (`refresh_lease_id`
plus `refresh_lease_until`, the agent task lease shape; the claim itself is
a compare and swap on the credential identity, both ciphertexts, so a
reconnect that only replaced the refresh grant refuses a stale claim before
any provider request) before talking to the provider,
and concurrent callers wait for the row to change instead of spending the
same refresh token twice. Every outcome write, success or failure, is
fenced by exact lease ownership and by the credentials the writer read, and
the one write that passes releases the lease. Response arrival order says
nothing about whose pair is newer, so an expired claimant's late success is
refused like its late failure. A refused write never hands out the pair it
fetched: the caller waits for the current owner's write and returns what the
row holds then, and a disconnected connection yields no credentials at all.
GitHub via `getInstallationToken` (`lib/githubAppToken.ts`) for the installation covering
the repo. The reconcile retries parked sources every tick, and a successful
sync flips a parked source back to active.

## S6. Inbound

Webhooks land in `/api/webhooks/linear` and `/api/webhooks/github-app`,
verify the signature, dedupe, store the raw event, and schedule the handler.

- Linear signature: HMAC SHA256 of the raw body with `LINEAR_WEBHOOK_SECRET`,
  header `Linear-Signature`, and `webhookTimestamp` within 60 seconds.
- Handler resolves the source (by `data.project.id`, `data.team.id`, or
  `repository.full_name`). A `paused` source returns `source_paused` before
  anything is applied: no task is created or updated, no comment is attached,
  nothing is spawned. A source in `error` keeps flowing. Nothing is lost: the
  reconcile pulls from `last_synced_at - 5 min` and that stamp does not move
  while the source is paused. Otherwise the handler runs `applyRemote`:
  - Issue create -> create task in the source project (if none by external id).
  - Issue update -> field level apply per S3.
  - Issue remove / deleted (Linear `trashed`, `archivedAt`; GitHub
    `deleted`) -> a task still open becomes `dropped` and keeps the row; a
    task already done or dropped keeps its verdict.
  - Comment create/update -> upsert comment.
- Reconcile: cron every 15 minutes runs `issueSync.reconcileSources`, which
  for each active source pulls issues updated since `last_synced_at - 5 min`
  and applies them. It also catches webhooks that never arrived.
- Import (`issueSync.importSource`) is a full pull with `last_synced_at` unset.

Inbound writes trigger the same observers as human writes: task history rows
(`actor_type: "system"`, action `synced_from_provider`), plan progress,
subscriber notifications, and a team activity event (S8).

## S7. Issue to agent

A task with `external` becomes a session three ways:

1. Board and task page: the existing assign to agent action.
2. CLI: `cast task start <id> --spawn [--agent <type>] [--isolated]
   [--worktree <name>] [--device <name>] [--as <definition>]` calls
   `/cli/work/spawn`, which shares `spawnSessionForTask` with `assignToAgent`.
   `--isolated` gives the session its own git worktree and `--worktree` names
   it (and implies `--isolated`). `--device` names the machine and `--as` runs
   the session as an agent definition; both mean what they mean on `cast
   spawn`, except that a team machine is refused and no saved default device
   applies (`createSessionFromCli` uses `defaultDeviceFor`; the task spawn does
   not). The flags are sent only when given, so isolation stays opt-in here.
   The caller is passed as `callerUserId`, so the cloud upgrade applies when
   `--device` names a managed cloud host.
3. Automatically. When an inbound event carries the source's delegation
   signal and `auto_spawn` is on, `applyRemote` schedules the spawn once per
   task (guarded by `conversation_ids` being empty). The signal is any of:
   the label equals `delegate_label`; the assignee matches
   `delegate_assignee` (Linear: user id, email or display name; GitHub: login;
   all case-insensitive); or, on Linear, the issue's delegate
   is the app user of the connection that serves the source (team connection
   first, then the source owner's personal one, the token's resolution). The
   third needs no source setting, and a connection without `app_user_id`
   never matches it. Delegation never bypasses `auto_spawn`. The task is
   created or linked on every issue event of an imported source whether or
   not `auto_spawn` is on; an issue whose team and project are both outside
   every imported source has no source and is ignored. Triggers
   also fire: every inbound event is normalized and handed to
   `agentTasks.matchTaskTriggers` as `issues/opened`, `issues/assigned`,
   `issues/labeled`, `issues/closed`, `issue_comment/created`, with
   `repository` set to the repo full name or the Linear team key. The CLI
   shorthands are `issue_opened`, `issue_assigned`, `issue_labeled`,
   `issue_closed`, `issue_commented` (`shared/contracts/triggerEvents.ts`).

Auto-spawn options come from the source (S1.3):

- Isolation is on unless `spawn_isolated` is `false`, so sources that existed
  before the field switch to worktrees on deploy. The worktree is named after
  the issue identifier, lowercased, with anything outside `[a-z0-9._-]`
  replaced by `-` (`eng-123`, `owner-repo-12`); a task with no identifier gets
  the daemon's `session-<shortId>`. A name over 64 characters keeps its tail,
  so identifiers that differ only in the number stay distinct. A re-spawn for
  the same task reuses the worktree and continues on its branch.
- `spawn_device` is one fixed device per source. `set --device` resolves the
  name against the source owner's devices and stores the device id; a team
  machine is refused. An offline device queues the start until it is back
  instead of falling back to another machine; a device that has since been
  removed falls back to normal routing.
- `spawn_definition` is stored by name and resolved at spawn time, and only the
  source's owner can set it: the spawn runs as the owner, on the owner's
  machine, and the name resolves across the owner's teams. An explicit
  agent type beats the definition's client; the task's own model and effort
  beat the definition's; the definition's `isolated` ORs in. If the name no
  longer resolves, the spawn is skipped and a task note says why.

The spawn posts one provider comment ("Codecast session <link> picked this
up"). The session's `cast task comment` and `cast task done` go through the
public mutations, so progress and the final comment flow back through S5.

## S8. Feed events

Inbound events are recorded as `external_events` rows (owned by the git
integration work) through `internal.externalEvents.record`, with `source`
`"linear"` or `"github"`, `kind` one of `issue_opened`, `issue_assigned`,
`issue_closed`, `issue_reopened`, `issue_commented`, `issue_status`,
`issue_edited`, the `issue { provider, key, url, title }` object, `task_ids`
set to the backing task, and `dedupe_key` = `<provider>:<issue id>:<kind>:<event ts>`.
A webhook names its kind from its action, and a Linear update whose
`updatedFrom` has `assigneeId` or `delegateId` is `issue_assigned`. A pull (import, reconcile) has no
action, so the kind is derived from the diff it applied
(`issueMapping.kindFromDiff`: created -> opened, status -> closed or status,
assignee -> assigned, labels -> labeled, else edited, a landed comment ->
commented), and a pull that changed nothing records no event and fires no
trigger (S7). Feed rows follow the task's workspace: a row is written only when
`task.workspace` is that team's key, and a delegation starts a session only on
a task the source's owner can open.
The web renders every row with `ExternalEventRow`
(`components/feed/ExternalEventRow.tsx`); issue kinds register their icon,
accent and verb through `registerExternalEventStyles` in
`lib/externalEvents.ts` so no second component exists.

## S9. Integrations page

`/settings/integrations` lists every app in `APP_IDS` (Slack, GitHub, Gmail,
Linear, Notion, and the token connectors Sentry, PostHog and a product's own
app) from `shared/contracts/appDescriptors.ts` and `appConnections.listConnections`, in two ledgers: team
connections for the team the reader is looking at, and personal connections
(S1.6). The query answers once per app per scope the connector supports,
plus the team's name; with no live team membership it answers personal
entries only, and the team ledger says so instead of claiming "not
connected". Each card carries connect, disconnect, who connected, health
(S1.5) and what it enables. GitHub and Linear cards carry the issue sync
sources, once, under the ledger that matches the current workspace, since
sources belong to the workspace and not to a connection: add, pause, remove,
sync now, delegation settings. The import picker lists the team's
installations and the reader's own. The OAuth confirm step
(`confirmConnection`) runs from this page when the callback lands with a
`#confirm=` fragment.

### S9.1 The issue as its tracker's link

One link draws an issue wherever it appears: the tracker's own logo and the
issue's name, opening the issue in its tracker (web `components/tasks/IssueLink`,
the phone's `components/tasks/IssueLink`). A synced task wears it on its page
and rows (`TaskIssueLink`; on the phone, under the title of the task screen), and an address in a
message becomes it.

- **Logos** are single-colour svg paths in `shared/render/trackerMarks.ts`
  (GitHub, Linear, Jira and Basecamp from simple-icons, CC0; Kaneo from its own
  repository, MIT), drawn in the app's accent by web (`lib/trackerGlyph`, which
  is also what `APP_LOOK` hands the integrations page) and by the phone
  (`TrackerMark`). An unknown provider keeps the plug.
- **An address** is read by `shared/contracts/issueLinks.parseIssueLink`, from
  the text alone: no fetch, no lookup on the server. It reads GitHub
  `/<owner>/<repo>/issues/<n>` (`owner/repo#n`), Linear `/<workspace>/issue/<KEY-n>[/slug]`
  (`KEY-n`), Jira `<site>.atlassian.net/browse/<KEY-n>`, the board or backlog
  with `selectedIssue=KEY-n`, the issue's page under its project
  (`/jira/software/c/projects/PROJ/issues/PROJ-7`, `/jira/core/projects/...`) and a
  service desk queue (`/jira/servicedesk/projects/SD/queues/custom/1/SD-12`),
  all `KEY-n`; a final `KEY-n` is read only under `issues` or `queues` of a
  path whose project key is the issue's own. And Basecamp `3.basecamp.com`
  to-dos and cards (the words "To-do" and "Card": an id says nothing to a
  person). https only, the host exactly, no userinfo, no port, nothing
  percent-encoded; anything else is null and stays a plain link. A comment
  anchor still opens the exact place. A self-hosted Jira or Basecamp cannot be
  told from any other site, so it stays plain.
- **Kaneo** has no address form to read: `external.url` is empty (S13), so a
  Kaneo task shows its mark and identifier and is not a link, and a Kaneo
  address typed into a message is a plain link.
- **In a message** a bare address (alone on its line or in a sentence) is the
  link with its name; a named link `[text](address)` keeps whatever its text
  holds (code, bold, an image) with the logo in front, unless the text is
  itself the name or address of some other issue (`namesAnotherIssue`): then the
  link reads as the issue it opens. The address is read before the words, so a
  Jira `SD-12` never opens our decision of that id. On web it is a reference
  in running text (the `prose` variant of `IssueLink`, drawn with the other
  references' `entity-ref--flow`): it wraps with its sentence, takes the size
  and weight of the words around it, and goes quiet in minimal style as a pull
  request link does. The bordered chip stays for a task's surfaces. A label of
  nodes names its tracker once in a hidden word, a label of words in the
  link's `aria-label`; on the phone the link's plain words are what a screen
  reader says after the tracker. It is never a preview card. Pull requests and commits keep
  their own pills. Copying a link that reads as the issue's name gives the
  address (`data-copy-ref` on web), copying one with the author's words gives
  the words, and on the phone a long press offers Copy link.

## S10. CLI

- `cast task show/ls` print the identifier and url when `external` is set.
- `cast task start <id> --spawn [--agent <type>] [--isolated] [--worktree <name>] [--device <name>] [--as <definition>]`.
- `cast trigger add --on issue_opened|issue_assigned|issue_labeled|issue_closed|issue_commented`.
- `cast integrations ls|connect <provider> [--personal|--team]|disconnect <provider> [--personal|--team]|candidates <provider>|import <provider> <ref> [--project <ref>] [--kind <kind>]|sources|sync <source>|pause <source>|resume <source>|remove <source>|set <source> [--delegate-label] [--delegate-assignee] [--auto-spawn on|off] [--push-new-tasks on|off] [--isolated on|off] [--device <name>|none] [--as <definition>|none]`. `none` clears `--device` and `--as`. `connect` binds to the active team unless `--personal`; `disconnect` acts on the one connected scope, or the one named.

## S11. A connection's own endpoint

A self-hosted tracker lives at an address its owner chooses, often behind a
proxy that wants its own header. A connection can therefore carry an optional
base URL and optional extra request headers.

- **Where.** `app_installations.endpoint_enc`: one encrypted JSON blob
  (`{ base_url?, headers? }`) under the token connection key
  (`tokenConnectors.ts`), beside `access_token_enc`. It is written by
  `connectWithToken` in the same request as the token, and a reconnect
  replaces it with the credential: none given is none kept. There is no way
  to change the address of a stored token, because that would let a team
  member send the team's token to a host of their choosing.
- **Who may carry one.** Only a provider whose adapter says
  `customEndpoint: true`, which means the credential is a token a person
  pasted for their own server. Linear (OAuth, valid at api.linear.app) and
  GitHub (an App installation, whose tokens are minted for github.com) are
  fixed. GitHub Enterprise Server needs its own App registration and token
  minting, so it is separate work.
- **Secret by treatment.** No query returns it, `endpoint_enc` included. The
  credential reader (`readTokenCredential`) decrypts it for an adapter, and
  an endpoint that cannot be decrypted fails the call rather than falling back
  to the default host. `scrubEndpoint` takes the base URL, its host (whatever the
  case), the token and every header value of 8 characters or more out of any
  message that reaches a log, a `last_error` or the candidates listing, in one pass that merges
  overlapping matches. A shorter header value is still sent but not scrubbed,
  so a value like `key` cannot eat ordinary words.
- **Headers.** At most 20, names are HTTP tokens, values one line of ASCII.
  Names codecast or the transport set (`Authorization`, `Content-Type`,
  `Accept`, `Host`, `Content-Length`, `Connection`, `Proxy-*` and the like)
  are refused, and the provider's own headers win on a clash. Headers need a
  base URL: without one the call would send them to the provider's own host,
  so a save with headers and no base URL is refused.
- **The address check** (`lib/outboundUrlGuard.ts`). https only, no
  credentials, query or fragment in the URL. The host must be public: not
  loopback, private, link-local, CGNAT, unique-local, an IPv4-mapped IPv6 of
  any of those, an internal-only name, or one of codecast's own hosts. A name
  is resolved (DNS over HTTPS, as `lib/guardedFetch.ts`) and every address the
  public resolvers return must be public. It runs when the connection is saved
  and again before every request (`endpointRequest`), since DNS can change. A
  redirect is an error and is never followed, to another host or the same one.
  **The checked address is not pinned.** Convex fetch cannot connect to a
  chosen IP and keep the name for TLS, so the runtime resolves the name again
  when it sends the request. A name that answers publicly over DoH and
  privately for the backend (a TTL 0 rebinding name, or split-horizon DNS) can
  therefore pass and reach a private address. The guard covers what public
  resolvers return, and the remaining gap is closed for a self-hosted install
  by an egress firewall that blocks the ranges the guard refuses (loopback,
  0.0.0.0/8, RFC 1918, CGNAT, link-local and fc00::/7) from the backend
  (docs/SELF-HOSTING.md, "Issue trackers on a private network").
- **The operator's allowlist** (`lib/privateHostAllowlist.ts`).
  `ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS` is a deployment variable of hostnames,
  addresses and CIDRs (IPv4 or IPv6). Unset is the default and means the full
  refusal above. It reaches the guard through `PrivateHostPolicy`, is read in
  that one module, and no user, team or connection setting can widen it. A
  listed hostname is allowed by name and need not resolve: the guard resolves
  over public DNS over HTTPS (Cloudflare, Google), which never answers
  `.internal`, `.lan` or single-label names, so **a tracker on an internal name
  has to be listed by hostname**, and a CIDR cannot admit it. A listed name
  that looks internal is never sent to public DNS, and a public-looking listed
  name is checked over public DoH and refused if an answer is a credential
  endpoint (below) or reaches the backend's own machine (loopback, `::`,
  0.0.0.0/8, tested with the allowlist floor's own predicate). The runtime then resolves the name again with its own
  resolver, which may expand a single label with search domains. An unlisted
  name that only looks internal is judged by its resolved addresses (all must
  be listed) when an address or range is listed, which only matters when such a
  name has a public record. With none listed (unset, or only hostnames) it is
  refused by name with no lookup, so it never reaches a public resolver. The
  names `localhost`, `*.localhost`, `localhost.localdomain` (and the `ip6-`
  aliases) cannot be listed and are refused as URL hosts by name, before any
  lookup and whatever is listed, since the runtime resolves them locally
  whatever public DNS says. One
  of codecast's own hosts is refused by name whatever it resolves to, so a
  listed range that holds the backend's own address admits any name pointing at
  it (list the narrowest range). A host with an empty label (`a..b`, two
  trailing dots) is refused outright. Never allowed, however an entry covers
  them: 169.254.0.0/16, fe80::/10, fd00:ec2::/32, fd20:ce::/32 and the named
  `CLOUD_METADATA_ADDRESSES` in `internalHost.ts` (100.100.100.200,
  192.0.0.192, IPv4-in-IPv6 forms included). The one exception is a listed
  internal-looking name, which is never resolved, so the guard cannot see it
  pointing at one of them: a listed name is trusted by name. An entry that holds loopback or
  0.0.0.0/8, or overlaps ::/96 (`::`, `::1`, IPv4-compatible forms), is ignored.
  Carried IPv4 is read through mapped, NAT64, the RFC 8215 local-use NAT64
  prefix (64:ff9b:1::/48), SIIT and 6to4. A listed address or CIDR allows a literal host inside it
  and a name whose every resolved address is inside a listed range, so a public
  name that resolves to a private address is still refused unless its address
  or name is listed. It is judged at save and on every request, https only and
  no redirects still hold for an allowed host, an entry that is not valid, or is
  broader than /8 (IPv4) or /16 (IPv6), is ignored (so /0 and two /1 halves
  cannot switch the guard off). An IPv6 range that holds ::1, overlaps ::/96 or
  covers IPv4 carried in IPv6 (mapped, NAT64, 6to4: the `IPV4_IN_IPV6` list in
  `internalHost.ts`, which the guard judges by the IPv4 address inside) more
  broadly than the IPv4 floor is ignored too, since it would let every IPv4
  address back in. That is /104 or finer for mapped and NAT64, /24 for 6to4. The entries in
  force are logged as a warning when the guard first reads the variable in a
  process.
- **Default endpoints are untouched.** A connection without an endpoint calls
  its provider's own host exactly as before, with a plain `fetch`.

## S12. Provider adapters

`issueSync.ts` owns what a sync means: the loop rule (S4), the conflict policy
(S3) and the one write path (`applyRemote`). An adapter
(`lib/issueProviders/`) owns how one tracker is spoken to. The engine calls
`adapterFor(provider)` and never branches on a provider id (a test fails if it
does).

A comment's author, as the tracker names them, is also what a task's shepherd judges a wake by (`task-shepherd.md` T4): the adapters fill the optional `author_id`, `author_bot` and `author_role` of `NormalizedComment`, and an issue event's `actor_bot` and `actor_role`.

An adapter provides: `connect` (the credential for a call), `normalizeIssue`
and `normalizeComment`, `diff`, `pushTask`, `createIssue`, `pushComment`,
`verifyWebhook`, `pull` (the reconcile and import fetch), `listCandidates`
(what a connection can import) and `healthRows` (the connections a webhook
stamps healthy).

Each provider verifies its own webhooks: Linear's route calls
`linearAdapter.verifyWebhook` (secret, signature, body, replay window), and the
reconcile (S6) stays the safety net every 15 minutes for a delivery that never
arrived. The two inbound entry points per provider (`onLinearEvent`,
`onGithubIssue`) stay where they are: each reads its own webhook event table.

A new tracker is its adapter file, a line in `lib/issueProviders/index.ts`, its id in
`issueProviderValidator`, and its fields (S14): `fields`, `fieldClock` and the
description in `shared/contracts/trackerFields`.

## S13. Kaneo

Kaneo (kaneo.app, open source, self-hosted) is the first adapter that talks to a
tracker at the owner's own address (S11, S12). Source: `lib/issueProviders/kaneo*.ts`,
`kaneoWebhooks.ts`, `lib/kaneoHttp.ts`.

**Connection.** A token-paste app (`kaneo`). The person types the address Kaneo is
opened at, an API key (Settings, Account, API keys in Kaneo) and any headers a
gateway in front of it wants, such as `CF-Access-Client-Id` and
`CF-Access-Client-Secret` for Cloudflare Access. The address is required.
Saving calls `GET /api/workspace` through `endpointRequest`, so the guard (S11)
and the scrub run on the first call as on every later one. A Kaneo key carries
no scopes: it acts as its owner. The card shows "set" or "not set" for the
address and the headers (`app_installations.endpoint_has`, two booleans) and
never the values. A reconnect types both again.

**Sources.** One Kaneo project is one source (`kaneo_project`). `external_id` is
the project id and `external_key` the workspace id. The picker lists every
workspace the key sees and the projects in it, minus archived ones.

**What Kaneo gives us, and what it does not.**
- A task has no update time, so `remote_updated_at` is the time we read it and
  says nothing about who edited last. The S3 `field_ts` guard cannot work on it.
  Instead `external.seen` holds, per synced field, what Kaneo held when we last
  looked (a hash for the title and the description, the slug, priority or user id
  for the rest). A read applies a field only when Kaneo's value differs from the
  one last seen, so a read that shows nothing new never touches a local edit. Our
  own successful push writes the pushed values into `seen`, so the echo of a push
  changes nothing. A read moves a field's record only when it could judge that
  field, that is when its time is not before our last push of it (`field_ts`): a
  pull fixes its clock before it fetches the board, so one that was in flight
  during a push shows the old value and must not make it look like Kaneo's. A
  push carries each field's read mark as it stood when the push began. The read
  mark (`read_n`) counts the reads that changed the field's record, and only
  reads move it, never a push's stamp. The stamp (`stampSeen`) records the
  pushed value unless a read moved the mark since. A read applied while the push
  was in flight was fetched before its PATCH, and a record claiming Kaneo holds
  the pushed value would hide the difference for good. A field left out is
  judged by the next read, which brings Kaneo's value home. A task stored before
  the marks existed reads as no read since. A push that failed leaves `seen`
  alone, so the next reconcile does not bring the old remote value over the
  edit. Linear and GitHub keep the S3 timestamps and are unchanged.
- A PATCH carries no version and Kaneo answers nothing about order, so two
  pushes of one task in flight could land in either order and leave Kaneo on the
  older value while `seen` recorded the newer one. Pushes of one Kaneo task
  therefore run one at a time (`lib/pushLease.ts`, `issuePush.ts`).
  - A push takes a lease on the task (`external.push_lease`, with the fields it
    writes in `push_fields`) before it reads the task's values. A push that
    finds the lease taken leaves its fields in `push_queued` and ends. When the
    holder lets go, the lease passes to one follow-up push of the queued fields,
    which reads the task's values at that moment. Edits made during a push cost
    one more push however many there were, and Kaneo ends on the newest local
    value. Only the holder's stamp records `seen`, and it takes the stamped
    fields out of `push_fields`, so the field_ts gate guards them from then on.
  - A read of Kaneo that lands while a lease is live shows a value in flight,
    the push's own PATCH or the one it replaces. So a read skips the fields in
    `push_fields` and `push_queued`: the Kaneo diff does not apply them and
    `seen` does not record them. A real change made in Kaneo during that time is
    judged by the first read after the push ends, which is the next reconcile
    (every 15 minutes) or the next delivery. Whoever wrote last at Kaneo wins:
    an edit queued before a remote change is pushed after it and overwrites it.
  - Every wait is behind a lease, and every lease expires. Each lease schedules
    its own expiry 5 minutes later, which lets go for a holder that died and
    hands the lease to a push of its fields again with the queue. The same goes
    for a follow-up that never began, so a stranded edit reaches Kaneo up to 5
    minutes late and a field is never guarded past a lease's expiry. A later push
    that finds the lease older than that takes it over the same way. Kaneo
    requests are cut off at 15 seconds by the guard, well inside the lease.
  - A stamp from a push whose lease was taken over, a success or a failure,
    records nothing and sets no error. Its PATCH may have landed after the newer
    push's, so the fields it was writing are pushed again, which repairs Kaneo.
  - What remains. A PATCH that reached Kaneo but timed out on our side leaves
    `seen` behind. The fields are guarded while the push runs, and the next push
    or read heals it. A push that timed out is retried (below), which writes the
    same values again.
  - A push that Kaneo refuses for now is tried again. A 429, a 5xx, a timeout
    or a dropped connection (the guard's "could not reach") schedules the
    push of the same fields again (`adapter.pushRetry`, `lib/pushRetry.ts`),
    after what `Retry-After` asked (seconds or an HTTP date) or else 15
    seconds, doubled for each retry, kept within 1 second and 2 minutes. At
    most 3 retries, and then the failure stays in `last_error` as before. Any
    other answer (a 400, 401, 403, 404, 422) would come back the same and is
    not retried. A retry is an ordinary push: it takes the task's lease, so
    order holds, and it writes what the task holds when it runs, never the
    value that failed. A field a later successful push has written since the
    failure (`field_ts` after the retry's `since`) is left to that push. When
    the lease's follow-up fails too, it and the retry may both push a field,
    which is harmless since both write the task's current value. A retry that
    finds the lease held is queued like any push, and the follow-up that takes
    the queue starts its own count, so a run of failures under a busy lease can
    retry more than 3 times in all, though each chain stops at 3. Linear and
    GitHub keep their pushes as they were.
- There is no "changed since" read. A reconcile reads the whole board every time
  (up to 10 pages of 100 tasks). The board's size is the count Kaneo gives
  (`pagination.total`) when it gives one, and else `pages * 100`, which over
  counts by less than a page and holds steady while the page count does. Comments cost one call per task, so a pull reads
  them for at most 40 tasks and stops reading them at the first 429. A board of
  more than 40 tasks is read in turns: a task's id puts it on a ring cut into
  `ceil(tasks / 20)` windows and each pull reads the window its round names, 20
  tasks on average. The round is the source's own count of completed pulls
  (`comment_round`, counted when a pull ends well, and 0 for a source that never
  synced), so it steps by one per round read however the pulls are spaced: pulls
  that overlap on the same round, a manual Sync over the reconcile or a chain of
  continuations, step it once. Every task is reached within two turns of the
  windows (1000 tasks: 50 windows, so within 100 pulls), whatever order the board
  lists them in, while the board's size holds, since a board that grows or
  shrinks re-cuts the ring. The cuts move after each turn, so a window that ran
  over 40 does not leave the same tail out for good, and a pull that stops at a
  429 leaves the rest of its window for the next turn. A 429 on a board page
  applies the pages already read, then fails the pull with "retry in Ns" in
  `last_error`. A 429 on the member list does not fail the pull and the assignee
  shows as the user id. Kaneo allows 100 requests a minute per key. A push that
  fails with a 429 or a 5xx is retried a few times (above).
- A response body over 16 MiB is refused, and the account label is capped at 80
  characters. An error body is scrubbed whole before it is parsed and cut to 200
  characters, so a key or a header value that sat across the cut is never shown in
  part. The retry-after value is scrubbed and cut to 12 characters the same way.
  The scrub (`scrubEndpoint`) matches each secret and header value as it is and
  as a server may echo it: inside a JSON string, with the `\/` JSON allows for a
  slash, and percent-encoded. A workspace or project name read from Kaneo is
  scrubbed and cut to 80 characters like the connection's label before it is
  stored as a source's name.
- A task that left its project is noticed in two ways, since Kaneo sends
  `task.moved` only to the project it moved into. The held row then carries
  `external.gone`, the task is dropped here as for a delete, and a push or a
  comment for it is refused before any request (`skipped: "gone"`). A task that
  comes back to the board is open again. Its status comes back from Kaneo if the
  task was still dropped by the sync. Whatever a person changed here while it was
  gone stays (the `seen` rule holds for every other field), and those changes
  were refused a push at the time, so the read that reopens the task pushes them
  once (`afterUpdate`): the fields it left alone that still differ from Kaneo's.
  A field Kaneo changed meanwhile takes Kaneo's value.
  - A delivery for a task another source holds, whose read shows a project other
    than the holder's, marks the holder's task gone, but only when the holder is
    in the same workspace as the source the delivery came to (the `workspace`
    key, the one access decision, never `team_id`). Any other holder is never
    touched. When the task is now in the delivery's own project, the same
    delivery goes on to read and apply it under this source, which binds it here
    and opens it again, so it does not wait for this source's next pull.
  - A pull that listed the whole board (every page, in one run, no 429 on a
    comment read) asks Kaneo about the held tasks it did not see
    (`kaneoSweep.ts`). A 404 or a task showing a different project id marks the
    task gone, and any other answer leaves it. Only a real 404 counts: an empty
    body, `null`, a list or an object with no string id is no task and no
    answer, so the sweep skips that task and a delivery fails with nothing
    written (`lookAtTask`).
  - Both go through one mutation (`kaneoWebhooks.markGone`), which writes only
    while the task is still held by the source that looked, still under the
    project it saw it in, and not already gone. A sweep makes up to ten reads
    before it writes and another source may adopt a task meanwhile: applying the
    old snapshot would bind the task back and drop it.
  - The sweep reads the source's tasks that are not gone through an index on
    `(external.source_id, external.gone)`, so rows that stay gone for good never
    use up the 1000 it takes. It reads at most 10 tasks per pull (`SWEEP_READS`),
    since a full pull already costs up to 10 board pages, 1 member list and 40
    comment reads against 100 a minute, and 10 more stays under about 65. The
    batch rotates by the source's pull round, so every missing task is asked about
    within `ceil(missing / 10)` pulls. A 429 stops the sweep and leaves the rest. A
    board of over 1000 tasks or an incomplete pull sweeps nothing.
- Status is a column slug. `planned` and `archived` are buckets beside the
  columns. The mapping runs over the column names and the final flag: dropped
  words, then done, review, progress, backlog, else open. `planned` is backlog and
  `archived` is dropped. Going the other way, a status picks the first column that
  maps to it, with in_review falling back to in_progress and backlog and open to
  each other. A status with no column leaves the remote status alone.
- Priority maps `no-priority` to none. The assignee maps by member email.
- Labels are not synced, and neither are subtasks. The due date and start date are read and shown (S14), never written back.
- A task has no stable public URL, and a link built from the address would show
  the address to everyone who reads the task. `external.url` is empty.

**Webhooks are a nudge.** Kaneo can POST a project's events to a URL and signs
the body with `X-Kaneo-Signature` (hex HMAC-SHA256 of the raw body under a secret
set on the webhook). There is no timestamp, so there is no replay window.
Each source has its own secret. Settings, Integrations has a Set up action
(`kaneoWebhooks.setupWebhook`, access checked like any source edit) that makes 32
random bytes, stores them encrypted on the source (`webhook_secret_enc`, never
returned by a query: `listSources` sends `webhook_set`) and returns the URL
`/api/webhooks/kaneo?source=<source id>` with the secret once. A source that
has a secret refuses a plain setup (`already_set`), since a page opened before a
teammate set it up must not replace it, and rotating (`rotate: true`) is the one
way to a new secret. The store makes that decision inside its own transaction,
so two first setups at once leave one secret and the loser is told so. Rotation goes through the shared consequential review in the app, which
says the old secret stops signing and what to paste into Kaneo. The source keeps
when and by whom it was last set (`webhook_set_at`, `webhook_set_by`), which the
card shows, so a webhook that stopped working can be traced to a rotation. `POST /api/webhooks/kaneo` finds the source from the query string and
verifies the signature under that source's secret (`kaneoAdapter.verifyWebhook`:
401 for a bad signature, an unknown source and a source with no secret alike, 400
for a body that is not JSON, 500 when the deployment has no connection key, for
every target alike). An unknown source or one with no secret gets the same
status and body, and the same HMAC runs against a secret nobody holds. The
lookups before it differ (no row to read, nothing to decrypt), so the route
does not claim equal timing. A
delivery for another project than the source's is skipped. It then schedules
`kaneoWebhooks.onKaneoDelivery` with the source, the event and the task id and
nothing else.

The handler reads before it writes. It reads the task with the source's own
connection, and stamps the read with the time it began, not the time the answer
arrived, so a push that commits in between outranks it. A 404 means the task is gone and a successful read that shows a
different, non-empty `projectId` means it moved: both apply the held issue as
deleted. Any other failure (429, 5xx, a timeout) returns and writes nothing, and
the reconcile (S6) settles it. Only a task whose link already belongs to this
source is touched (`external.source_id` equals the source), and a delivery never
rewrites `source_id`. A delete event for a task that still reads fine deletes
nothing. The apply passes no event kind: the diff names the kind, so an echo or a
replay that changes nothing fires nothing, and a new comment fires a comment
event. Events with nothing we sync are skipped, and `task.due_date_changed` is read for the due date (S14). The 15 minute
reconcile stays the safety net.

Deliveries are coalesced per source and task. The first delivery for a task reads
it. Later ones inside 5 seconds write nothing and schedule one trailing read at the
window's end, so the last change is never missed and a bulk edit or a replay costs
one read plus one more per task. A delivery that another read answers is claimed
before the connection is asked for, so it costs no credential read. A comment
event counts apart from edits. The state
is one small row per (source, task) in `kaneo_deliveries`, so a burst of any size
(a bulk import sends thousands) never writes the source's own row, which pulls
patch, and is not bounded by the size of one document. The source is stamped as
heard from once a minute. A cron (`crons.ts`, every 5 minutes) deletes the rows past
their window through the time index, 200 at a time, and schedules another run only
after a full page, so traffic never starts a clean-up of its own.

The project, its columns and the workspace members are held for 60 seconds per
connection and scope (`kaneoCache.ts`), so 25 deliveries cost one read of each and
25 task reads, well under the 100 a minute. Errors are never cached. A delivery
that shows a status slug or an assignee id the held list does not know reads that
list again before it maps, since mapping by guess would record the guess as what
Kaneo holds. A push reads the columns fresh, and reads the members again when its
person is not in the held list, so it never writes a deleted column or misses a
member added a moment ago. A pull reads the members fresh. A miss reads a scope
again once a minute at most (a person with no Kaneo account, or a key that may not
list members, misses every time), and a list loaded by the same read is not read
twice.

**Errors.** Every message that leaves the adapter goes through the scrub: the
key, the header values and the address never reach `last_error`, a log line or a
client.

## S14. Each tracker's own fields

A tracker has fields a codecast task does not: a milestone, a cycle, an estimate, a
due date. They are read and shown, never written back (editing is later work). The
fields codecast already syncs (title, description, status, priority, assignee,
labels) are not described again.

**S14.1 Description.** `shared/contracts/trackerFields` holds, per provider, a list of
`TrackerFieldSpec` (key, label, one of five types: text, number, date, choice,
link, and `editable: false`). Each adapter exposes it as `fields`. GitHub: milestone
(link), issue type (choice). Linear: cycle, project milestone (choice), estimate
(number), project (link), due date (date). Kaneo: start date, due date (date). GitHub's
linked pull requests are not in the REST or webhook issue payload, and reading them
takes one more request per issue, so they are not read. A new tracker adds its
description and its adapter, and no screen.

**S14.2 Values.** The normalizer puts them on `NormalizedIssue.fields`, per field key
a value, `null` (the tracker says it is empty) or no key (the read does not carry
it). Merging into the held row: a value replaces, `null` clears, no key keeps. A value
this build cannot read (an unparseable date, an empty name) says nothing, so it
neither sets nor clears. Text is capped at 200 characters (never in the
middle of an emoji, which Convex would refuse), links at 500 and
http(s) only, at most 16 fields. Sources of the shapes: GitHub's REST description
(`issue.milestone`, `issue.type`, the same keys in the `issues` webhook), Linear's
GraphQL schema (`Issue.cycle`, `estimate`, `project`, `projectMilestone`, `dueDate`; the
`IssueWebhookPayload` carries the same, with the `cycleId`-style ids beside them),
Kaneo's task row (`startDate`, `dueDate`; `GET /task/{id}`, the board, and the
`task.due_date_changed` event, and there is no start-date event, so that field fills on a reconcile or any other read). A Linear
webhook that sends only an id, with no object, says nothing. One that sends
`cycleId: null` with no `cycle` key clears.

**S14.3 Storage.** One row per task in `task_tracker_fields` (`task_id`, `fields`,
`remote_updated_at`), never on `tasks` or `tasks.external`. It is read through the task's
own access rule (`taskMining.webTrackerFields` for the apps, `tasks.get` for the CLI,
both `canAccessTask`), and deleted with the task: `adminDeleteTask` and the team
deletion plan. Account deletion never deletes tasks. A row is written only when a
value changed or its time moved (S14.4), so a reconcile that finds the same issue again writes nothing. Stored
values carry their own type, and a client draws one only when its key and type are in
its own copy of the description (`shownTrackerFields`), so an older client skips a field
a newer server sends.

**S14.4 Order.** The row's `remote_updated_at` is the newest event applied (S3): an
older event never overwrites a newer value. A newer read of the same values moves
the row's time only on a provider clock (`fieldClock: "provider"`, GitHub and Linear),
where an older replay that differs must then lose. For the same reason a clear that
finds no row leaves an empty one there: without it the clear's time is lost, and an
older event writes the value back. Kaneo's `remote_updated_at` is the
read time (`fieldClock: "read"`), so a read of an unchanged task writes nothing at all.
The price: a replayed older Kaneo event that differs, after a quiet newer read of the
same values, is not caught. The 15 minute reconcile corrects it. A comment-only
stand-in and a deleted issue never write fields.

**S14.5 Existing tasks.** Tasks synced before this get their fields without a manual
backfill. After a source's normal reconcile, `reconcileSources` starts one read of the
whole source for its fields alone when `fields_read` is older than `FIELDS_VERSION`
(`readTrackerFields`, lib/trackerFields). The read never goes through `applyRemote`, so
it starts no agent, writes no feed row, fires no trigger and changes nothing else of a
task, and it asks for no comments. It writes only tasks this source holds
(`external.source_id`). It holds a lease (`fields_reading_at`), taken as it starts and
renewed by each run, so two never run at once, and stamps the version when it ends. A
read killed on its way renews nothing, and a reconcile starts it again after three
hours. A run that fails tries its own pages again, later each time. After eight
failures, or when the source is paused, it gives the lease back and a later reconcile
starts over. It is bounded by the usual hop limit, and tasks past that fill in when they
next change. An import fills the fields on its way and stamps too. Bump
`FIELDS_VERSION` when an adapter learns a field.

**S14.6 Screens.** The task page (web, and the inline panel through the same component)
and the phone's task screen draw the held fields as rows, one renderer per type, only
those with a value. A link opens the tracker's page in a new tab, or on the phone in
the outside browser. The row reaches the screen through the store like a task's
comments: a `trackerFields` detail collection fed by `taskMining.webTrackerFields`,
pinned while the task is open and capped, so the page paints without it and a failed
read leaves the page whole. The status shows `external.state_name`, the tracker's own
name for it. `cast task show` prints the fields from `tracker_fields` on the task the
server returns: an older server sends none and an older CLI ignores them.
