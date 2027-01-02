# Issue sync: Linear, GitHub, Kaneo and Jira issues as tasks

A task can be backed by a Linear issue, a GitHub issue, a Kaneo task or a Jira issue. The task is the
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
external: { provider: "linear" | "github" | "kaneo" | "jira", id?: string, url?: string, author?: string, not_sent?: boolean }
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
- Jira follows the same list. Its three ways out (`taskPushContext`, `commentPushContext`, `newTaskPushContext`) ask `taskMaySync`
  where they read the task's content, and every send, a field push, a comment and a new issue, goes through
  one of them. A security level drops the list with everything else that waited (S15). Jira keeps its own conflict rule on top: a held field is left out of `seen`,
  so a push that finds Jira changed it meanwhile writes nothing over it, and the next read gives Jira the win.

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

## S15. Jira

Jira Cloud is the fourth adapter, spoken to at the owner's own site address (S11, S12). Source:
`lib/issueProviders/jira*.ts` and `adf*.ts`/`markdownToAdf.ts`, `lib/jiraHttp.ts`. The webhook handlers
live in `kaneoWebhooks.ts` (`onJiraDelivery`, `heardFrom`, `heldJiraIssue`, `nextHeldJira`, `markJiraGone`) because a new module of Convex functions
needs a generated api entry, so they can move to a module of their own with the next codegen.

**Connection.** A token-paste app (`jira`) with three fields: the account email (stored in `config`, not a secret),
an API token (encrypted like every token) and the site address (the encrypted endpoint, S11, required). Calls use
HTTP basic auth, `email:token`, through `endpointRequest`, so the https only rule, the private address refusal at save
time and per request, `ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS` and the no redirect rule apply. Saving calls
`GET /rest/api/3/myself`. The token, the basic pair and the header values go through the scrub on every error path,
and the error body is scrubbed whole before it is cut.

**Sources.** One Jira project is one source (`jira_project`): `external_id` is the project id and `external_key` the
key. The picker lists projects through `GET /project/search`, minus archived ones. An issue's id is Jira's numeric id and
its identifier is the key. A project key can change and an issue can move, so the numeric ids are what is stored and
searched (`project = <id>`, digits only, never a string from a person).

**Ids belong to a site.** Jira numbers its projects, issues and comments per site, so two sites hand out the same ids. Every
Jira id codecast stores carries the site in front: `acme.atlassian.net:10001` for an issue, the same form for a project (a
source's `external_id`) and a comment. The site is the host in lower case without a trailing dot, the port when there is one and
the path of the address without a trailing slash. The path matters: a scoped API token reaches a site through
`https://api.atlassian.com/ex/jira/<cloudId>`, so every such customer shares one host, and only the cloud id tells their sites
apart (`api.atlassian.com/ex/jira/<cloudId>:10001`). An id splits at its last colon, and the key is only ever data (never put in a
URL path, a query string or an index by itself). `jiraMapping.ts` makes the id (`scopedId`) and takes it off again before any
call (`bareId`, which refuses an id of another site and anything that is not a number, since the id goes into a path). A source
whose site is not the one its connection points at reads and writes nothing and says so.

The link to an issue is `<site address>/browse/<KEY>` when the address has no path. A gateway address has no `/browse` of its own,
and the real address of the site is not known from the connection, so a task on a gateway address has no link rather than a wrong one.

A team can add a source only for the site its own connection is for (`connectionReaches`): the id says which site it is, and
a team that holds a connection to its own site must not claim a project of another and so shut out the team that is connected
to it. The check runs in a mutation, where a sealed value cannot be opened (with the key service that takes a fetch), so the
connection keeps the site key in the clear in `config.site`, written by the server when it is stored and refused from a client
(`parseTokenConfig` lists only the form's keys). A connection without it reaches nothing.

**One site, two teams.** Two teams may sync different projects of one site, and an issue can be moved from the project of one
to the project of the other. Then both teams hold the same issue id. Everything that finds a Jira task or comment by its id
takes the one in the source's workspace (`taskByExternal` with the source's workspace, the held issue lookups of the webhook
handlers, the comment lookup by task), so a team's reconcile never writes into the other team's task and never rebinds it.
A Jira read that names no workspace finds no task (there is nobody's workspace to look in), and a read whose source was removed while
the pull or the delivery was running applies to nothing (`applyRemote` answers `no_source`): the lookup by id alone would take the
first task with that id in any workspace. Every caller in production names a source. The other providers' ids are one row each,
so for them the same early return is what keeps a removed source from reaching a task. The
team the issue moved to imports it as its own task, with the title, description and comments Jira shows that team's account,
and the first team's task is marked gone by that team's own check, as for any issue that left its project. Nothing is copied
between the two. Other providers keep the single lookup by id. If a site's project is renamed or moved to another address, the
site key changes: see Renamed site below.

**Renamed site.** The key is the address the connection points at. When the address changes (a site renamed, a gateway
replaced by a direct address) the ids of the existing tasks and sources no longer name it and the source parks with the message
that the site is not the one connected. Remove the source and import the project again under the new address. The import creates
new tasks, and the old ones stay on codecast with their history (gone from the source), so expect duplicates until they are
dropped. Nothing is merged for the person.

**Fields.** Summary, description, status, assignee, labels and comments. Priority is not synced and is never touched.
- Summary is one line of at most 255 characters, so a title with a line break goes as one line.
- A label has no spaces, so `needs review` goes as `needs-review`. Labels go out as the labels added and removed since Jira's set was
  last seen (`update.labels` with `add` and `remove`), computed against `external.seen.labels`, so a label someone added in Jira in
  the meantime is not taken off. A task with nothing recorded compares with what Jira shows when the push reads it, which takes off
  what Jira has and the task lacks, as the whole set did before. What a push records as seen is the set the task holds (what we
  sent), not Jira's set at that time: a label someone added in Jira meanwhile is then a change the next read brings into the task,
  and a label someone removed is gone from the task after it. Recording Jira's own set would hide both from every later read.
- The description and comments are ADF (REST v3). `markdownToAdf.ts` and `adfToMarkdown.ts` convert both ways and must not lose
  text. A construct with no counterpart falls back to readable plain text (panels become a quote with a bold label, tables
  become pipe tables, task lists become `- [ ]`, an unknown node becomes its text). A mention is kept as
  `[@Name](jira-mention:<id>)` and an attachment or media node as `[label](jira-adf:<base64url json>)` limited to a
  list of node types, so a round trip keeps both and a forged link of that scheme is refused. `adf.test.ts` holds a corpus,
  a second trip that must not change anything and a seeded fuzz that checks no word is lost. A task list inside a bullet, a
  quote or an ordered item, where ADF refuses one, is written as a bullet list that keeps its `[ ]` and `[x]`.
- Reading and writing take time linear in the text (`adfSafety.test.ts` holds a bound with slack for the inputs that made
  the first version quadratic).
- A description pushed from here replaces Jira's document whole. Before it goes, `adfLoss.ts` writes the description Jira
  holds now through Markdown and back and compares the two, ignoring what Jira fills in itself (ids, layout, widths). When
  they differ (a panel, a colour, a macro or extension, an emoji, a merged cell, a status lozenge and the like) the description
  is not sent. The title, labels, assignee and status of the same push still go, and the task's `last_error` says which
  kind of content stopped it, so the person edits that description in Jira. What is lost on a round trip is therefore
  never written over, and what cannot be written back is the reason a description stays unchanged at Jira. A difference of
  whitespace alone is no loss (a trailing space, an empty paragraph, a bold run that ends in a space, a trailing line break),
  and a pasted link that Jira shows as a card is the same link.
- The description a person wrote and Jira would not take stays theirs. The note is made on every push, not only the one that
  tried, for as long as ours and Jira's differ. The push also records a digest of the description Jira held then
  (`external.seen.description`, see Conflict and echo), so the echo of a later push, which carries Jira's old description with a
  newer time, is no edit. It records that digest only when nothing was recorded yet: a push that sent only a title never hides a
  description someone edited in Jira meanwhile, and the next read brings that edit in. When Jira's description moves, the normal rules apply: it replaces ours (unless a newer local edit
  protects it), the text it replaced is kept in the task's history, and the note goes.
- Parent and subtask links are not synced. A parent set in codecast stays as it is: a read of the issue never moves or
  clears it (`keepsLocalParent`).
- The assignee is matched on push only by an email Jira shows (`/user/assignable/search?issueId=<id>`, the id and not the key),
  never by a guess. A person whose email Jira hides is left as they are. A lookup that fails for a reason that would come back
  the same does not stop the status move after it: the rest of the push goes and the note says the assignee was not changed
  and why. A rate limit or a server error is thrown for the push to retry.

**Status.** Jira's statuses are a workflow, not a list, so a status is moved only through a transition the issue offers now
(`GET /issue/{id}/transitions`, then `POST` the transition id). The transition is chosen by the target's status category
(`new` is open, `indeterminate` is in progress, `done` is done), refined by the status name (backlog, review) and the
resolution (a won't do or duplicate is dropped), and by the exact status name when the task has one. A transition whose
screen asks for a field with no default is not run. When no transition leads there, nothing is forced: the issue stays,
and the reason (the status it is in and what the workflow offers) lands in the task's `last_error` while the other
fields of the push still go. A per source map of custom statuses is not part of this change.

When a category has no status of its own (a review with no review status, a backlog with no backlog status) the move falls
back to the neighbour (in progress, to do). If the issue is already in that neighbour category nothing moves. Among several
transitions to a category the status the task last held wins, then one whose name fits the category (In Progress for in
progress, In Review for review), then one that is not named like a stop (Blocked, On hold, Waiting) and only then any.

**Conflict and echo.** Jira stamps `updated`, so S3 applies as for Linear and GitHub: `field_ts` decides. But `updated` moves for
anything (a comment, a field we do not sync), so a read newer than our edit says nothing about whether Jira holds our value. Jira
therefore uses the mechanism Kaneo has (S13), the same code (`dropUnmoved` in `lib/issueMapping.ts`, and the lease of
`lib/pushLease.ts`):
- `external.seen` holds, per field, what Jira held when we last looked: a digest of the title, of the description as Markdown, the
  id of the status, a digest of each label (sorted) and the assignee's account id. A read records them (`readAfter`), and a push records what
  went through (the result it returns, `stampSeen`), never what it only meant to send.
- A read of an issue that is older than the one the task holds (`external.remote_updated_at`; equal times apply) brings nothing, its
  comments included: two fetches that land out of order cannot put an older title back, nor a comment that was limited to a role since.
  The newer read saw the issue as it is, and what only the older one saw is not the team's to keep (a comment that is still there comes
  with the next read, which lists them all). The clock moves with every newer read, also one that changed nothing, and a comment
  delivery applies the whole issue it read like any other. A restricted task, and the read that lifts its level, are judged by the
  level's own times (below).
- A write whose answer never came (a 502, a dropped connection, an action that died after the PUT) may have landed. The push says what
  it is about to write of the title and the description before it writes (`sent` of the digests table, a digest per field, the last four of each, no label),
  and Jira showing one of them is our own write: the guard of the next push and `dropUnmoved` count it as ours, so the person's next
  edit goes out and the read that shows the first one puts nothing back over the second. A read that shows one settles it (and those
  before it), a read that shows something else says Jira moved on, an answered push of the field clears them, and a restriction keeps them, only to say that a text coming back is ours. A read
  records a text as Jira's only when it differs from the record and is not one of these, so a person's own words are never taken for Jira's. A write Jira refused
  for good (a 400, a 404: nothing was written) is forgotten again at once, but only the digest that very push added, so the same text typed in
  Jira later is Jira's own edit and an earlier unanswered write is not forgotten with it. A timeout, a 5xx and a 429 may have written it and stay.
- A remote field applies only when Jira has moved off what we saw. A read that shows Jira unchanged leaves a local edit that never
  got there (a 429, a status no transition reaches, an assignee Jira would not take) where it is, whatever Jira's `updated` says.
  When both sides changed the same field since `seen`, Jira wins, as on Kaneo.
- Jira's pushes take the task's lease, one at a time, and a field a push is writing is left alone by a read meanwhile. The time of
  a push (`field_ts`) is the time it began, not the time it ended: Jira stamps `updated` when the write arrives, and an edit made in
  Jira while the push ran is later than the beginning and earlier than the end, which a read would otherwise take for older than
  our write and never bring in. A push of several groups (`pushApart`) can outlast the lease (5 minutes) on a very slow Jira, and the lease is not renewed: a push that took it over is judged by the
  number and by its own read, as any push is. Two refusals in one push leave a note naming the first. A push looks at its lease and at the task once more right before the write of its title, description and labels (`noteSent`): one that no longer holds the lease, because another push took it over, sends nothing and its fields queue behind the holder, so an older push cannot overwrite a newer one. One whose task a level took out since it began sends nothing either, queues nothing and notes nothing, so no word of ours is taken for Jira's at a later level. A request already on its way cannot be recalled. The status move and the assignee write of a push are not behind that look: a push that lost its lease can still send them, and the stamp of a lost push records nothing.
- A push does not take from Jira what the last read of ours did not see. A title or a description whose value in Jira is no longer
  the one on record (`seen`) is not sent: the push says so in the task's note (`its description changed in Jira since it was last
  read`), and the next read brings Jira's value in, with the usual rule that Jira wins. The note of a description stays after that read, the only word the person gets that their edit was not sent, until the description is edited again or a push of it goes through, or a later read brings a description that replaces one Jira said (a change made after the refusal). The title's note goes with its read. A label is added when it is not on record
  and removed only when Jira holds it, the record has it and the task no longer does, so a label someone added in Jira is never
  taken off.
- A push that did part of its work records only that part. A push that throws after a write (the title went, the status move met a
  429) carries what landed on the error (`landed`: the fields, what Jira holds of them now, what they replaced), and the engine stamps
  that before it records the error, and retries only the rest. Without it the next edit of the title would be judged as Jira's
  change and lost. One result shape serves a success, a refused label and a failure, and the engine stamps it as it is, so a field the
  adapter learns to report cannot be forgotten on one of the paths. A push also stamps the time (`field_ts`) only of the fields it sent: the adapter names the ones it did not
  (`unsent`: a title or a description Jira moved first, a description that would lose content, a status no transition reaches, an
  assignee Jira has no account for), and a field left unstamped is judged by the next read as if no push had been tried, so Jira's
  value that was there first comes in instead of being called older than a push that sent nothing.
- A read fetched while a push runs can be newer than the beginning of the push and older than its end. The push writes a title
  and then moves the status, a read fetched between the two shows the new title and the old status, and it lands after the push is
  stamped. So a Jira push also records, per field it changed, the time it ended and the digest of what Jira held when the push
  looked (`external.pushed_over`; not the last read's record, which Jira may have moved off unread). The digest comes from the push's
  own first read of the issue, for every field the push changed (title, description, status, labels and assignee alike; labels go out as additions and removals, so a push that sent none replaced nothing and a label added in Jira meanwhile is news to the next read). A read that was made at or before that time and still shows the replaced value says nothing about the
  field: it is not applied and not recorded. A change made in Jira after the push ended is later than that time and applies, also when
  it moves the field back to the old value. A change made in Jira inside the window, to exactly the old value, is lost until the
  next edit (it cannot be told from the late read).
- A status the workflow cannot reach, or an In review it cannot hold, is recorded as what Jira holds then, so a reconcile keeps ours,
  and a real status change in Jira afterwards still applies. A task with no status recorded yet (one just made here) takes the status
  Jira held when the refused push looked.
- A field with no record of its own on a task that has a record for others, and a local edit stamped on it, is the case of a task
  just made here (its status was set at create, its description empty). The first read of such a field only records what Jira holds
  and applies nothing, so a status set at create that a refused push never moved survives the reads that come before the retry.
  A create therefore also records an empty description as seen (it sends none), so a description written after it is not mistaken
  for an unrecorded field Jira holds. The link of a task made here stamps its status as ours for the same reason, whatever the
  create sent (the issue starts in Jira's first status, which no read has recorded): a status set soon after, which a rate limit
  refused, is not undone by the read of the create. The create also reads the issue once, right after Jira returns the id, for its
  status and the time it was last changed, and records them as what the task has seen, so the first read of the issue is judged like
  any other: a workflow that starts in a backlog status or in one counted as in progress leaves an open task open, and a move of the
  issue in Jira before that first read still applies (a task made as open and moved to Done in Jira ends as done). The same read
  takes the assignee a project gives a new issue by default. When it fails, the status and the assignee stay unrecorded, the link
  carries no time of Jira's (our own clock would be later than Jira's, and the first read would be taken for an older one), and the
  first read of the issue records both and moves nothing: they are stamped at the earliest time, so that read is judged whenever it
  was made and the rule of a field with no record of its own drops what it shows. A move made at Jira before that read is recorded
  with it and applies from the next one. There is no exception for an open task any more. Jira's priority is not synced, so a default
  priority is no move either. The read cannot stop the link: its failure is caught. A field edited while the create ran is pushed after the link, as the ones the create could
  not set are.
- A row that has nothing recorded at all (made before this) behaves as before: nothing is dropped. The record of the status, the labels
  and the assignee exist only for Jira and Kaneo, so Linear and GitHub rows are unchanged.
- Known limit: the status is recorded by id, so a change of resolution alone (Done to Won't do, with the same status) is not
  noticed while the task holds that status.
The one extra rule is the echo of our own write in Jira's spelling. The adapter's `diff` drops a
title, description or label set that equals ours once both are written the way Jira writes them
(`canonicalTitle`, `canonicalLabels`, `canonicalDescription`), so a push is not undone by its own return.
A description write is not read back: Jira may give the text back respelled (case, formatting, whitespace, punctuation), and a second request would also see an edit someone made in Jira
between the two. What a read finds is Jira's, whatever it looks like. A person's own words are known by the digests noted before the write (below), and the only cost is a known limit: when
Jira respells a description we wrote, a second edit of it made before the next read of the issue is refused as a change of Jira's (the push says so in the task's note, and the person's text stays on the task and in its history),
and the read that brings Jira's spelling in puts the words of that text in the history. A level takes Jira's spelling out like any text of Jira's.

**Webhooks.** An administrator creates the webhook in Jira (Settings, System, WebHooks), with the URL
`/api/webhooks/jira?source=<id>` from `setupWebhook` and its secret. Jira Cloud signs the exact body with it:
`X-Hub-Signature: sha256=<hex HMAC>`. The adapter refuses a delivery with no signature, another method or a wrong
value, compares in constant time (`lib/hmac.ts`), and answers an unknown source or a source with no secret with the same 401 as
a wrong signature, with the HMAC run against a placeholder so the work is alike. A deployment with no connection key answers 500
for every target so Jira retries. The URL says which secret to judge by. Jira retries a failed delivery up to five times, and a
delivery is a nudge: the issue is read again from Jira and applied through `applyRemote`, so a replay or a duplicate changes
nothing and no coalescing table is needed. A comment event reads the issue with its comments. A deleted comment stays on
our side, as it does for every provider. A task held under another source is never touched.

An issue is gone only when Jira's own signed `jira:issue_deleted` says so, Jira still answers 404 for it, and a call that needs
the account (`GET /myself`) succeeds. A 404 is also what Jira says for an issue the account lost the right to see, and a
task dropped for a permission would be a task lost. So a 404 on any other event keeps the task, stamps it with a line that the
issue is not there for this account, and leaves it to the next reconcile. Any other failure waits for the reconcile.

An issue that sits in another project than its source's is gone from this one, the way a deleted issue is: the task is
dropped, marked gone (`external.gone`), and no push or comment is sent for it any more. A delivery says so by reading the new
project (the route passes the project a delivery names to the handler, which holds the tasks and decides). A reconcile says
so too, since a moved issue leaves the project's search without a word: after each pull the adapter asks Jira for the held issues
that are outside the project (`id in (<up to 50 ids>) AND project != <id>`, at most 1000 held tasks a pull, so at most 20
queries, and a source that holds more goes on in the next pull from where this one stopped, `held_after`) and applies those as gone. The
check runs only when the pull is whole (never between the pages of one that goes on) and a chunk Jira answers with an error
(it answers 400 when none of the ids of a `id in` search is visible) is logged without content and skipped: the rest goes on,
the pull's sync mark moves and nothing is marked gone on the strength of a check that failed. A push of a field and a comment
posted from here are both refused when the issue now lives in another project than the one imported, before anything is written.

A delivery for an issue we hold nothing of waits 20 seconds and is then run once more, whatever its event (except a
deletion). An issue made at Jira by a push here is announced before its id has been linked to the task that made it, and a
read in that window would import it as a second task. So the create links the task the moment Jira returns the id: it makes the
issue, moves nothing and reads back only its status and time (a failed read changes nothing). When the task's status is not open, the same step that links also takes the task's
lease for a push of the status and schedules it (`then`), so the move is an ordinary push (it takes the lease, records what it
did, and leaves the usual note when no transition reaches the status). A read or a delivery that comes in between finds the link,
and the status it shows (as the create left it) is not taken for Jira's move. If the action dies right after the link, the
scheduled push is still there, and a later push of the status finishes it once the lease runs out. The hand-off is the one every
other push gets (`handOff` in `issuePush.ts`): the push, and the expiry that frees the lease if the push never runs.

Known window: one round trip is left, between Jira's answer to the create and the step that links the task. A reconcile whose
search lands in it imports the new issue as a task of its own, next to the one that made it. Merging the two would mean choosing
what to keep of the comments, history, links and children a person made on either, and a wrong choice loses their work, so
nothing merges them. Both tasks then name the same issue, reads go to one of them, and the person drops the one they do not want.

**Reconcile.** Every 15 minutes through `POST /rest/api/3/search/jql` (the current search endpoint, paged by
`nextPageToken`), ordered by `updated, key`. A JQL date is read in the time zone of the account that searches, so the
window is written as relative minutes, `updated >= "-Nm"`, with N counting from the last sync minus the overlap, which no zone
moves. A 429 is honored: a `Retry-After` of five seconds or less is waited out once, a longer one is thrown with its delay
(`retry in Ns`), and an outbound push retries after the delay (`pushRetry`). A 429 in the middle of a pull goes on from the page it
was reading, after the wait Jira asked for (`lib/issueImport.ts`), so a big project is not read from its first page again by every
run that meets the limit. The source shows the wait in its note, and the chain gives up with an error only when the limit stops it
20 times at the same page, after which the next sync starts from the first page. A run that goes on after a limit counts no hop of the
50 a listing may chain. The window's minutes ride in the page token and only with one: a run stopped before any page (the first search,
or the check of who the token is, when a page to go on from exists) starts again from `since` and counts the minutes then, so the
window does not begin where the first look did, minutes before. A 429 on the very first request of a run with no page to go on from is
the plain error. The check of who the token is sits inside the same handling, so a continuation whose first request meets the limit
waits at the same page instead of losing it.

A source has at most one such import waiting (`issue_sync_sources.import_wait`: the name of the chain and the time it goes on). A run
that meets the limit while another chain waits is the duplicate and schedules nothing. A reconcile leaves a source whose chain waits
alone (it reads the source again at its turn, since a chain may have begun to wait, or the source been paused, after the list was
made), and a sync pressed meanwhile (the web, the CLI) starts no second chain: the source's note already says it goes on by itself, and
the press returns at once. A continuation runs only while the source names its chain, so one that is not the current chain, one of a
source that was paused (a pause clears the wait), removed or added again, stops without a request. Only the chain ends or replaces a
live wait: a run of another (a reconcile that ends, or fails) leaves it and its note as they are, and the run that was reading when the
source was paused gets no wait from its limit. Each hop of the chain renews the wait, so a chain that has run for hours is never taken
for a dead one; one whose job was lost (a deploy between) stops blocking when its time is over by 15 minutes, and the next reconcile reads
the source again. The chain's own end, or failure, clears the wait. What `Retry-After` asks is waited out for 6 hours at most.

A pull starts by asking who the token is (`GET /myself`). Jira answers a search with a token it does not know with 200 and an
empty page, which would read as a healthy project and move the window, so a pull whose token has no account behind it is
parked with the 401 and nothing is read. The window of a run that continues (`nextPageToken`) is the one it began with, kept
in the carried page token as `<minutes>:<token>`, because a page token belongs to one query. A comment list that the search
embedded in part is read again from the first comment.

A good read of an issue takes away the note that said Jira does not show it to this account (clears_error), and only that
note. A note about a push stays until a push clears it.

**Security level.** An issue under a Jira security level is visible to only some of the people who can see the project, and a
team is those people and more. Every read asks Jira for the `security` field and for `issuerestriction` (search, single issue,
the delivery's read, the read a push starts with, the check for issues moved out of the project).
- An issue with a level is not imported, and neither are its comments.
- A team-managed project has no security levels: it limits an issue to project roles (the padlock), the field `issuerestriction`
  with the shape `{ "issuerestrictions": { "projectrole": [...] }, "shouldDisplay": true }`, empty when there is no limit. A
  non-empty `issuerestrictions` counts as restricted, as a level does. This shape is taken from Atlassian's documentation and is
  unverified against a real site (see Not checked against a live site).
- A task already held whose issue gets a level stops syncing and has what Jira wrote into it taken out (`lib/issueRestricted.ts`).
  One rule holds for every task, imported ones too: a value goes when a read of Jira wrote it, and stays when a person or an agent
  wrote it here. The record of it is `external.from_jira`, and it never holds a text. The title and the description have a digest of
  what the last read put there: a field whose value still matches goes, one that differs was changed since and stays, and so does a field no
  read ever wrote. A title or a description that matches any a read ever wrote goes too (`titles_ever`, `descriptions_ever`): a person who
  put an earlier text of Jira's back wrote nothing that Jira did not. The labels are judged one by one (the digests of the labels reads
  added, `labels_ever` for the copies), in Jira's spelling. A person who typed exactly what Jira had written cannot be told from the read, so
  that text goes too. The digests are bounded (200 a field): a field that goes past the bound is marked (`titles_over`,
  `descriptions_over`) and every text of it is taken for Jira's, which costs a person's own text on that task and nothing else. A text a
  person types while the task is restricted is theirs and is not cleaned.
  A copy (a session's names, a history row, a notification, a feed row) is taken out whenever it may hold what Jira said, without
  asking whose text it looks like: the person's own text is safe on the task or in the row kept for it. The title becomes
  `<key> (restricted in Jira)`, the description is cleared, and `external.restricted` is set. The comments Jira brought in are deleted
  (a person's own, and one of ours that Jira shows back, stay, until Jira shows back a text that is not ours). The activity rows of Jira
  lose the title and the summary, every notification about the task is replaced, the short name and the sessions' names made from the title
  go (a session a person named keeps its name), the search index follows the title. What stays: the key and link, the status and its
  history, and the person's own comments.
- **The digests are not on the task.** A hash of a short title or label can be guessed, so `seen` (of a Jira task), `sent`, `from_jira` with its lists, `wrote_ever` and `pushed_over` are one row a Jira task in the table `issue_sync_digests` (`lib/issueDigests`, one row, index `by_task_id`), and the task record never holds them.
  No client query, no sync log row, no CLI or HTTP route, no export and no dispatch answer returns a row of it: only the engine reads it (`issueSync`, `issuePush`, `lib/issueRestricted`), through `withDigests`, and writes it through `patchWithDigests`,
  which takes the digests out of an `external` it is given and keeps the row to exactly what that `external` carries. A lease or a hold is a plain patch of the task and never touches the row. Only the two deletes below remove a row: no push, read or dispatch path does, so a row left with no digest holds nothing. Every write of a task's `external` goes through `lib/issueDigests` (`patchWithDigests`, or `patchExternal` for a record that may carry digests the row must not lose), and a source test fails a plain patch of it anywhere else, so a stamp, a lease or a hold cannot put the digests back on the task.
  The row goes with its task only, by the two paths that delete a task row: `tasks.adminDeleteTask`, and the deletion of a whole team (`lib/deletionPlans`). A source removed leaves it: the project may be added again, and a missing row reads as nothing being Jira's, so a level after that would leave Jira's words readable. Kaneo keeps its `seen` where it was.
  The table is new in this change: nothing was deployed with the digests on the task, so there is no migration. `jiraDigests.test.ts` reads every public task query, the CLI's and the sync log as a teammate who joined after the level, and finds neither a name nor a hash;
  it checks the delete, a source removed and added again with a level before or after the read, and fails when a public function reads the table or a plain write puts `external` on a task. The source test is a pattern and is easy to pass by accident (a variable, a `replace`, a spread), so the settle every Jira test makes also checks, at run time, that no task row holds one of the five fields.
- **Our words are noted before the write.** The adapter notes the texts of a push before it sends them (`noteSent`: `sent` for the title and the description, `wrote_ever` for those and for the labels it adds), so a write that lands and whose answer is lost (a 502, a dropped connection, a dead action) leaves them
  noted at any level that comes after. A write that never reached Jira leaves the same digests behind: they say only "this text is ours", it is a text a person typed here, which is on the task and in its history, and a text Jira had said first is never noted (the rule below), so a digest of
  it can neither send nor drop anything and costs no more than its bytes (bounded, 50 a field). A write Jira refused for good (a 4xx, not a 408, 425 or 429) takes back exactly what its own call added to `sent` and to `wrote_ever` (`forgetSent`), and nothing an earlier write noted. A timeout, a 5xx and a lost connection take back nothing.
- **Nothing written under a level is ever sent, and the lift is an ordinary first read.** The restriction drops everything that waited:
  `held_fields` (a task filed elsewhere too: the level wins), the push lease and its queue, `unconfirmed`, `seen`, `field_ts`, `pushed_over` and `read_n`
  (`sent` stays, see the write whose answer never came, above, and so does `wrote_ever`, the digests of the titles, descriptions and labels
  we wrote or are about to write, noted before the write goes out, and those of a task made here: they only say whose a
  text is, for `readWrote`, the `*_ever` lists and the cleaning of the history, and never send or drop a change of Jira's). One rule for the title, the description
  and each label: what Jira ever said is Jira's (`from_jira` and its `*_ever` lists, a label it removed before the level too), and `wrote_ever` speaks only for a
  text Jira never brought first, so a text a person typed back after Jira had said it goes with the level. A text sent again moves to the end of its list, which keeps 50. The restriction raises
  `external.level_n`. Every scheduled push carries the number from the moment it is scheduled (the first push of an edit, a hand-off, a follow-up of the lease, a retry), as do a late stamp, a `lostStamp` queue and a
  scheduled comment push, and `pushNow` compares it once, with the row it has just read, so a level and its lift between the groups of one push (`pushApart`) sends nothing either. One that finds
  another number sends nothing, queues nothing and records nothing (a comment gets its mark): no time of Jira's is compared with ours for this. A job without a number runs at the
  task's current number: none exists, the Jira sync is not shipped.
  A push that was in flight may finish its request but records nothing, and a retry scheduled before the level that runs after its lift finds
  another number, and an edit made after the lift goes by its own push. While the level is on, an edit schedules no push (`schedulePushTask`) and a comment is not asked
  for. A person's edit is on the task and stays there, never sent, and no text of Jira's is. The read that lifts the level finds a task with no record, so it brings
  Jira's value of every synced field (title, description, status, assignee, labels: priority is not synced), and sends nothing (a text we sent before the level
  is Jira's value then too: `dropUnmoved` does not take it for an echo). A title, a description or
  labels of a person's that this read replaces go to the history first (`keepReplaced`, a row `text_replaced_by_sync` with the old text and nothing of
  Jira's, which the restriction leaves alone), and so does a status or assignee a person changed here and the read replaced, and what
  waited when the level came (`external.dropped.fields`, kept to the lift, a deletion during the level included). That list is `external.unconfirmed`: the fields edited here that Jira has not confirmed. A field enters it when its push is scheduled (only a field Jira is sent: a priority never) and leaves it when a push of it is accepted and the task still holds what the push sent (an edit made while it ran, whose own push has not begun, stays), a read takes Jira's value over it or a read that is not older than our write shows our value, so a push that failed or was refused for good keeps it there, and the lift names it. A label change
  that did not go, and a cleared description or assignee that waited, say so in words and never as a blank row. The assignee is read as a first read
  too: a Jira assignee with no account here clears ours (an agent's seat stays) and the label shows Jira's name. The history is read in pages that stop
  at a row and byte budget (`editedSince`): past it every field counts as edited, a row too many rather than a person's edit that is nowhere. After that the task is as Jira
  shows it. A label a person put on while the task was restricted, and a label taken off, are in that case no edit of Jira's: they are replaced like the rest.
- A comment is decided when it is written. `schedulePushComment` (`lib/issueRestricted.ts`) asks for its push only if, in the transaction that wrote it, the
  task is not restricted and is filed in the workspace of its source (`commentMayGo`), and a comment whose push finds the task restricted,
  away or at another `level_n` is not sent then or later. The Jira adapter reads `security` before it posts, and a level it finds takes the task out. A comment whose post may have landed (a timeout, a 5xx, a lost connection: the mark then says `answer_lost`) and that Jira then delivers is the same comment: it takes the mark off and is not a second one. It is found by the time Jira says the comment was made, within 5 minutes of ours, so the reconcile that brings it 15 minutes later finds it too. An unmarked comment of ours with the same words is looked for first, and a comment that was refused, or never sent under a level, is never linked to one of Jira's. A comment that was never sent and will not be tried again, after the last attempt at "restricted, no news" or a failure with none left, carries the same mark. Such a Jira comment carries the one mark `external: { provider, ours, not_sent }` (no id), written in the
  transaction that wrote it or by `issuePush.markNotSent`, and the lift never clears it: the web comment stream and the phone's task screen
  say "Not sent to Jira", and a restricted task says "Edits stay in Codecast" beside its title on both. A note codecast writes for itself is never
  asked for and gets no mark. Every person's comment (web, phone, CLI, agents) is written by `insertTaskComment` and decided by `schedulePushComment`.
  Linear, GitHub and Kaneo decide at the push as before.
- A level is news only to a read not older than the newest read that showed the issue
  without one (`external.clear_at`, Jira's own clock, moved by a read of the issue only, never by a deletion or a task marked gone, whose
  time is our own clock): an older restricted read that lands late takes nothing out of a task that never was lifted. Equal times take
  it out. A pull's answer that an issue left the project, and a push that found a level (`issuePush.levelFound`), are judged by the same
  rule (`levelIsNews`). A push that finds a level that is no news takes nothing out, and its fields (or its comment) go again through the ordinary retry, a bounded number of times, carrying the number of the push.
  An issue that left the project and came back is open again as on Kaneo, but only when the read that marked it gone dropped it
  (`external.gone_dropped`): a drop a person made before it left stays.
- A push that finds the level before any read does (the issue has a level, the task does not know yet) takes the task out at once
  and drops the fields it was sending, with the time Jira gives the issue's last change as `restricted_at`: a read fetched before it
  is skipped, and the read that lifts the level is later than it.
- The read that found the level keeps its time (`external.restricted_at`). A read fetched before it, or at the same time, is skipped while the
  task is restricted, so a read that began before the level was set cannot put the content back. The read that lifts the level keeps its time too
  (`external.lifted_at`), and a restricted read of the same time or before is skipped: it cannot take the lift back. A deletion of a restricted
  issue leaves the task restricted. An issue that moved to another project and also got a level has its content taken out before the task is
  marked gone, also when it was already marked.
- A task is found by the workspace of the source, and, when none is there, by the source that linked it (`external.source_id`): a
  task whose workspace changed since is still read, and taken out, and not imported a second time as a team task. A task of another
  workspace or another source is never taken.
- A page fetched before the level was set can import an issue that is not held. The next read that finds the level takes the task out:
  a pull asks for the issues changed since the one before, and the issue changed when the level was set.
- The cleaning of the copies is read in pages. The transaction of the restriction marks the task, redacts it and its sessions, and
  nothing else. The comments, the history, the activity rows and the notifications are cleaned in scheduled steps
  (`issuePush.sweepCopies`, the first one too), each safe to run again, which stop when the level has been lifted. A step reads at most
  2,000 rows and 2 MiB (`SWEEP_BYTES`), whichever comes first, in pages of 8 rows. The bytes are counted as stored, in UTF-8 (a
  Japanese description is three bytes a character, and a history row holds two of them), and a row may be 1 MiB, so a step ends having
  read at most 2 MiB and one page, far below the 16 MiB a Convex transaction may read. A page that ends inside the rows of one time and reads
  nothing newer is followed by one twice as long, so the rows of one time are not gone past (only a time held by more rows than a step
  reads, or by more bytes than it may, is). The step past the comments of one time is taken only when a page deleted nothing: a page that deleted made room for the rest of the time. A step that fails ends the chain, and nothing but a later read starts it again: the next
  read of the issue that is still restricted begins the cleaning over from the comments (every step is safe to run again). The notification
  step goes through ten people at a time and carries the last person it did, not a place in the list: the list is made again at every step
  from the team's members and the task's followers, so a member who joined or left meanwhile does not move the rest. A person who left the team
  before their step is no longer in the list, and a notification of theirs that quoted the title stays. Until the last step has run, a row it
  has not reached still holds what it held.
- Not reached: a copy outside the database such as a backup or a push already delivered to a phone, and a row of the sync log that
  sits in a scope the task has since left. The sync log's own rows for the task take the restriction like any save (the merged row
  holds the placeholder once the outbox has written it, a few tens of milliseconds after the save), and the test that runs random
  steps looks for every text of Jira's in every table. The records Convex keeps of the arguments of a job the sync scheduled (a feed event, a trigger) hold the title for as long
  as Convex keeps them, and they are not ours to edit. What an agent or a person made from the text is the person's or the agent's
  own: the transcript of a session started from the task and the brief queued for it, the brief sent to an agent, a message to a role, a summary, acceptance
  criteria or a verification note an agent wrote, and a request already made to a model. A site that sends no `security` field
  behaves as before.
- Known limit: a level that the connected account is not a member of makes Jira answer 404 for the issue, which cannot be told from
  a permission that was lost, so the task keeps its content and says Jira does not show the issue (the note of a 404). Content is
  taken out only when Jira answers the issue with the level in it.

**Comments.** A comment that only some people can see (a `visibility` role or group, or a service desk comment that is not
public) is never imported, and one that becomes restricted is taken off the task and the task's `last_comment_at` moves, as
for every deletion of a comment, so a replica reads the thread again. A comment posted from here is sent as an
internal one (`sd.public.comment`, so a customer on a service desk project never reads it). Every provider's comment we post
is stamped `ours`, and only Jira reads restricted flags, so for Jira our own comment that Jira reads back as restricted is not
taken away. The same text in Jira's spelling is the same comment (`sameComment`):
a list written as `* one` that comes back as `- one` is neither rewritten nor made twice.

**Not run against a live site.** The whole adapter has been tested against fakes of Jira's REST answers, written from Atlassian's
documentation, and not against a real site. A free Jira Cloud site is enough to check it: connect, import a project, edit both sides, make a task from codecast and set up one webhook.

**Not checked against a live site.** The answer of `/myself` for a token Jira revoked, the 200 with an empty page for a
search under a bad token, the `sd.public.comment` property, the `hierarchyLevel` of an issue type, the exact `X-Hub-Signature`
format and the JQL for moved issues are taken from Atlassian's documentation and have not been run against a real site. The
same holds for the gateway address of a scoped token (`api.atlassian.com/ex/jira/<cloudId>`), the `issueId` parameter of the
assignable search and the 400 that a `id in` search answers when no id is visible. The `issuerestriction` field of a team-managed
project (its name and the shape of its value) is taken from Atlassian's documentation and has not been seen on a real site.

**Not in this change.** Jira Data Center and Server: REST v2 with wiki markup and a personal access token would fit the same
seam (`ProviderConn.user`, `endpointRequest`, the mapping), but Atlassian's documentation shows no signature or secret for its
webhooks, and an unsigned delivery is refused, so it is not shipped. Custom status maps, priority, sprints, custom fields and
attachments' upload are not synced.

Pages of Atlassian's public documentation this was written from: the Jira Cloud REST v3 OpenAPI description
(`dac-static.atlassian.com/cloud/jira/platform/swagger-v3.v3.json`), the Cloud webhooks page
(`developer.atlassian.com/cloud/jira/platform/webhooks/`, secret and `X-Hub-Signature`, retries, events, JQL filter), the
manage webhooks page (`support.atlassian.com/jira-cloud-administration/docs/manage-webhooks/`) and, for the Data Center decision, the
Data Center webhooks and personal access token pages (`developer.atlassian.com/server/jira/platform/`).
