# Issue sync: Linear and GitHub issues as tasks

A task can be backed by a Linear issue or a GitHub issue. The task is the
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
  push_new_tasks: boolean,        // tasks created in the project are created on the provider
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

`issueSync.pushComment` posts one comment (`commentCreate` or
`POST /issues/{n}/comments`) and writes the id back.

Both write `external.synced_at`, `external.field_ts`, and `last_error` on
failure. Failures are logged, never retried in a loop: the 15 minute reconcile
(S6) is the retry.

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
GitHub via `githubApp.getInstallationToken` for the installation covering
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
trigger (S7).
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

A new tracker is its adapter file, a line in `lib/issueProviders/index.ts`, and
its id in `issueProviderValidator`.
