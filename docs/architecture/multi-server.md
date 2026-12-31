# Multi-server: one daemon, several servers, one server per session

## Problem

A person can have work on more than one codecast server: their own
deployment, a client's, an employer's. Running one daemon per server doubles
every cost of a daemon (processes, watchers, ports) and splits one machine into
two that do not know about each other. This design puts one daemon in front of
several servers and keeps what each server sees to its own work.

This is the daemon and CLI half. The phone app has its own section below. The
desktop app switches between servers through Codecast > Server (a relaunch into
the chosen server, each server keeping its own sign-in, see
`docs/SELF-HOSTING.md`).

## Rules

- **Folder rules** map a path prefix to a server. The **longest matching
  prefix wins**, resolved by the same helper the server uses for team folder
  mappings (`matchDirectoryMapping`). A folder no rule covers goes to the
  **default server**, which is `convex_url` and `auth_token` in `config.json`
  and is always named `default`.
- **Two rules for one folder are refused**, even for the same server and even
  spelled differently (`/a/b` and `/a/b/`, a symlink and its target). A rule
  naming a server that is not stored, a rule on `/`, a relative folder, and two
  servers that share an origin are refused too. The check runs when a rule is
  written (`cast server rule add`) and again when the file is read, so a hand
  edit gets the same answer. A store that fails it takes no effect at all.
- **A session syncs to exactly one server, ever.** The first server a session
  is synced to is recorded in `session-servers.jsonl` (`servers/ledger.ts`) and
  never changes. Moving or removing a rule later only decides where a *new*
  session goes. History is never copied across. A session that existed before
  any server was added is pinned to the default. The pin of a start also stores
  the folder the start named (`folder` on the ledger line), which is the one
  folder the session may be resumed in whatever the rules say by then.
- **A child session follows its parent's server**, whatever folder it runs in.
- **A fork or an agent switch settles on what is already pinned.** A call that
  pins several sessions at once (`pinAll`) gives each the server its session, or
  else its conversation, already has, and only then the server asked for. A
  restart between the cache write and the pin therefore cannot hand a fork to the
  wrong server.
- **A call that names sessions on two servers is refused** before anything is
  sent.

When rules cannot take effect (an invalid store, an organization policy that
sets `convex_url`, a server this machine is not signed in to), the folders they
cover are **held back**, not sent to the default. Folders no rule covers keep
syncing as usual.

**A `servers.json` nobody can read holds everything.** A file that is not valid
JSON, not shaped like a servers file, or holds a rule whose folder cannot be
compared (relative, or `/`) says nothing about which folders belong to which
server, so no folder is known to be the default's. The daemon then refuses every
new session, whatever folder it runs in, and the CLI refuses every command that
talks to a server, with the file named in the error. A session already pinned
keeps syncing to its own server. `--server default` still runs, because the
person asked for the default by name, and the machine's own commands are not held.
A file that parses but fails validation (two rules for one folder, a rule naming
a server that is not stored) still holds only the folders it has rules for, since
those rules are known.

**A pin outlives its server.** The ledger is read at boot even when `servers.json`
is missing or empty. A session pinned to a server that is no longer stored
(removed with `--force`, file deleted by hand) is refused, never sent to the
default, and the daemon builds the router for it. A machine whose ledger holds
only default pins runs the plain `SyncService`.

## Where things live

| Piece | File | Notes |
| --- | --- | --- |
| Default server | `config.json` | Unchanged. No migration. |
| Extra servers, rules | `servers.json` (0600) | Each entry has its own `url`, `auth_token`, `user_id`, `team_id`, `web_url`, `mode` (absent is `full`) and `share` (absent is `["resources"]`). |
| Session ledger | `session-servers.jsonl` | Append-only, first line per session or conversation wins. |

`servers.json` is a separate file on purpose. A machine with no `servers.json`
runs exactly the code path it always did: `createDaemonSync` returns the plain
`SyncService`, and the tests assert the same requests go out and no file is
written. Tokens stay out of `cast config` output.

Each extra server's token is stored encrypted for this machine, the way
`config.json`'s is, and is only ever sent to that server's origin. The tests
record every request the daemon's HTTP layer makes (the router, the lanes' raw
requests, and the CLI's selection path) and assert that none carries a token that
belongs to another server. The transcript redaction list holds each extra
server's token in every stored and sent form, as it does the default's.

## The daemon

`servers/routedSync.ts` is a router with the `SyncService` interface. The
daemon holds it where it held one `SyncService`, and every existing call site
works unchanged. Each server gets its own `SyncService` (own URL, own token),
created lazily.

- **Keyed calls** go to the server the ledger names. The router reads only what
  is typed as an id: a field called `...Id` or `...Ids`, and the argument
  positions of each method that hold one (`routedSync.ts`, `namedBy`). Free text
  (a title, a message, a log line) names nothing, so a title that mentions
  another session's id never moves a call. A transcript path is matched by the
  session id in its file name. A call that names a pinned conversation goes by
  the pin, never by a path argument. A create goes to the server the folder rule
  names, and is pinned *before* the call so a failed first attempt still never
  moves. A call that binds a session to a conversation pins them to the server
  the call was sent to, once it went through: a call that failed binds nothing,
  so the next try is routed again. A call that hands out command ids (a peer
  transfer's export request) remembers them against the server that issued them,
  so the outcomes and the discard that name them go back to that server.
- **Machine calls** (resource snapshots, managed-session heartbeats, browser
  tabs, tree snapshots, message counts, local mirror activity, live sessions)
  are split by owner. Each server gets the machine's own facts (CPU, memory,
  version) and only its own sessions' rows.
- **Feeds** (pending messages, permission answers) are read from every server,
  each with its own token, and joined. The ids are remembered against the
  server that sent them, so the handler's answer goes back to the same one.
  Image storage ids ride the same way, since a storage id is only good on the
  server that holds the file. A server in `sync-only` mode (below) is read and
  then dropped whole: nothing it sends is joined or remembered.
- **Lanes** (`servers/lanes.ts`) give each extra server its own presence: a
  30 second heartbeat carrying identity and health, plus the categories the
  server is shared (see Sharing below), and a subscription for the commands that
  server sends. A lane command runs through the daemon's own
  command executor with a config naming that server, so results, leases and
  claims go to the right place. A lane refuses machine-wide commands (restart,
  update, export a folder, config writes), commands for a conversation pinned to
  another server, and session starts in a folder another server's rule owns.
- **The default server's commands are checked the same way** (`admitCommands` in
  `servers/boot.ts`, called before the command executor runs a batch). A start,
  resume or fork in a folder another server's rule owns, and a command for a
  conversation pinned to another server, is answered with the reason and never
  run, once per command. The owner is read from the ledger first and the folder
  rule second. Every conversation a default command names is pinned to the
  default, so a rule added later cannot move it.
- **Every command is attributed before it runs**, whichever server sent it
  (`servers/attribute.ts`, one table entry per command the daemon executes, a test
  keeps the table equal to the daemon's switch). The session id, the parent
  session id, the folder (`path` of an export, `cwd` of a command run) and a tmux
  pane target (resolved to its session through the pane's `@codecast_*` options)
  are checked against the ledger and the rules. A command is refused when what it
  touches belongs to another server, when its session and its folder disagree, or
  when a pane cannot be matched to a session on this machine. With the ledger or
  `servers.json` unreadable every unpinned session and folder is refused.
  A lane runs a start, resume or fork only for its own folders, never `status`.
  - **A pin never turns the folder checks off.** A folder a command reads or
    writes (a merge's worktree and target, a cloud sync's local root, a config
    path, a line root, an export) is the sending server's whatever session the
    command names. Only the folder a session is *placed* in (the `project_path`
    of a start, resume, fork or backend switch) is decided differently: the rules
    place a session that is not pinned, and a pinned one is exempt only in the
    folder it was placed in, stored with its pin or recorded as its transcript's
    cwd. Any other folder must be the sender's by the rules, so a lane cannot
    resume its own conversation in the default's folder, and the default cannot
    resume one in a folder another server owns.
  - **A path is checked as written and where this machine puts it.** Another
    machine's `/Users/x/app` becomes `<home>/app` here (`folderOnThisMachine`), as
    `export_folder` and the folder fetches handle it, so both forms must be the
    sender's.
  - **A folder the daemon resolves after admission is checked again** before
    anything runs in it: the cwd a start or resume ends up in (a foreign path
    mapped under home, a convention, a clone, a regenerated transcript's checkout)
    goes through `placeRefusal` (`servers/boot.ts`, `servers/place.ts`) for the
    conversation's server, the default's when nobody pinned it. A refused start
    shows the rules' own message.
  - **What the default hands out is checked too.** A workflow run whose folder or
    session another server owns is not launched, and a due scheduled task whose
    folder or conversation another server owns is dropped from the list the
    scheduler sees (one log line per task).
  - **A key names a session when the ledger knows it.** `stream_browser`'s
    `sim:<session id>` key is that session; any other key is looked up in tmux only
    when `session_uuid` and `tmux_session` do not already attribute the command.
  - **`export_session` of a session nobody pinned** is held to its transcript's cwd,
    and so is a start, resume, fork or backend switch whose own session nobody
    pinned: a lane cannot resume a session that lives in a default folder (the
    transcript's cwd) and pin it to itself by naming one of its own folders.
  - **`run_cast` runs for the server that sent it.** The argv is read like the
    cwd: a `--server` of any other server (either spelling, anywhere in argv) is
    refused, `decide` and `server` are refused behind a leading `--server` as well
    as first (the daemon's own guard refuses them with no router running too), and
    every token that is a path on this machine (absolute, `~/`, relative to the
    cwd, the value after `--flag=`, glued to a short flag as `-Cdir`, or after
    `@`) is a folder the sender must own. The
    child's environment names the default server (`CODECAST_SERVER=default`: the
    daemon's own removal of that variable, in `main.ts` and for agent spawns, does
    not touch this child), so the CLI's folder rule cannot send it to the server
    whose rule covers the cwd. A single-server machine's env is
    untouched.
  - **A file a command names is a folder.** `cap_publish`'s `instructions`
    (`<file>#<heading>`) is read relative to home, as `kitPublish` reads it, and
    checked as that file. `cloud_browser_sync` names a conversation, which another
    server may not hold. `attribution.args.test.ts` keeps a table of the modules a
    handler hands its arguments to (`DELEGATES`) with each argument they read and
    whether it names a session, a folder or a file, so a new read cannot go
    unlisted.
- **Sessions are pinned when the daemon's conversation cache is saved**
  (`pinCachedSessions`, called from `saveConversationCache`). That is where an
  agent switch and a fork record their new session, so each gets the server its
  conversation already has, else the default, without a pin call of its own.
- **A feed row never decides where a conversation goes.** A row a server sends
  for a conversation pinned to another server, or by an extra server for a
  conversation not pinned to it, is dropped (logged once). Message, command and
  storage ids from accepted rows route their answers back to the sender, and
  conversation ids are never remembered from a feed. So a server cannot claim a
  conversation by naming it, and the messages a server delivers are only for
  conversations it owns. A row that names a session (a permission answer carries
  only `session_id`) is held to the same rule, so a server cannot answer a prompt
  in a session it does not hold.
- **A token belongs to its server's address.** `servers.json` stores
  `token_origin` beside the encrypted token, and a token whose recorded origin is
  not the server's address, or that has none (written by hand, or before login
  recorded it), is sent nowhere: the server counts as signed out, and `cast server
  ls` and the daemon say to run `cast server login <name>`. An extra server must
  use `https://`, except on loopback.
- **The site address is derived from `<name>.convex.cloud` and from nothing
  else** (`servers/site.ts`). A deployment serves its functions at
  `<name>.convex.cloud` and its HTTP actions at `<name>.convex.site`; the heartbeat,
  command answers, lease releases, sign-in and the daemon's per-conversation calls
  go to the second. For an extra server the site is derived only when the parsed
  hostname ends in `.convex.cloud`. Any other address (a self-hosted deployment,
  `acme.cloudfront.net`, `convex.cloud.acme.io`) needs its site stored with it:
  `cast server add <name> <url> --site-url <https address>`. A server with neither
  has no site: `cast server add` refuses it, `cast server ls` lists it as a
  problem, its lane sends nothing and logs why, a conversation on it is refused
  with the same message, and a `cast` run against it errors. A text replace of the
  first `.cloud` would send the token of `https://acme.cloudfront.net` to
  `acme.sitefront.net`. The token is pinned to the site as well:
  `cast server login` records `token_site` beside `token_origin` when a site is
  stored, and a token whose site was edited since is sent nowhere. The default
  server keeps the derivation it has on main. A lane's command config carries
  its server's site as `site_url`, and the daemon's command executor and stable
  context read it before the `.cloud` replace, so commands from a server with a
  stored site run and are answered at that site. A `cast` command run with
  `--server` or by a rule derives its site from the address itself (about a
  hundred call sites), so a server whose stored site is not what that gives
  (an explicit `--site-url`, or `.cloud` earlier in the hostname) is refused for
  commands and still syncs through the daemon.
- **A lane's `web_url` is the lane's own.** The default's web address is never
  put in a lane's config.
- **Images follow the conversation.** A storage id is good only on the server
  that holds the file, so `getImageUrl(storageId, conversationId)` resolves the
  server from the conversation's pin at every call site, the peer transfers' bundle
  downloads included. A conversation on a server this machine cannot reach is
  refused, not asked of the default.
- **Rules reload while the daemon runs.** The router checks the stamp of
  `servers.json` (mtime, size, inode) when it is used, at most once a second. A
  changed file governs the next new session, lanes start, stop or restart to
  match, a sign-in changed with `cast server login` is used from the next call,
  and a pinned session never moves. The feed subscriptions follow the file too:
  a server that was removed or signed in again loses its subscription and its
  connection, a server added gets one, and an unchanged server keeps its own. A file that stops parsing holds new sessions
  as above and a fixed file frees them. A daemon that booted with no
  `servers.json` runs the plain `SyncService` and cannot reload, so it exits when
  the file first appears through the daemon's own restart path
  (`restartDaemonProcess`: launchd, a self-spawned lineage, systemd or an
  unsupervised daemon, with the log queue persisted), which starts it again with
  the router, as after a self-update.
- **`servers.json` is edited under a file lock** (`servers.json.lock`), by the
  `cast server` commands and by the daemon when it saves a refreshed team id, and
  a sign-in re-reads the file under the lock before it writes, so neither loses
  the other's edit.
- **Reading the file is cheap.** The parsed file is kept and read again only when
  its stat stamp changes (a file written in the last 25 ms is always read again,
  since a rewrite in the same timestamp tick would carry the same stamp). A
  machine with no `servers.json` pays one stat per question and opens nothing, and
  the only timer a single-server daemon runs for this is the 1 second stat of the
  file.

### What each server sees

Every place the daemon reports per-session or per-machine data, and where it
goes:

| Data | Default server | Extra server |
| --- | --- | --- |
| Transcript sync, session registration, project paths, skills lists | its own sessions | its own sessions (router) |
| Messages waiting for local sessions, permission answers | its feed | its feed, own token, unless the server is sync-only (then dropped) |
| Message status, image offload and download | by id | by id (router, remembered ids) |
| Commands, command results, command claims | heartbeat, subscription, poll | lane heartbeat and subscription, lane config |
| Machine resource snapshot | machine sample, unattributed processes, its sessions' processes | only when shared `resources` (the default): machine sample, its sessions' processes, no data folder |
| Answer to the resource report (park, background, unattended, ranks) | acts on its own sessions, and its park request is the machine's | acts on its own sessions only (the ledger decides), never parks the machine |
| Managed-session heartbeat batch, tree snapshots, message counts, local mirror activity, live sessions | its sessions | its sessions |
| Browser tabs | its tabs, and an empty report so stale rows clear | the same |
| Heartbeat | full beat, with project roots, git plane and line checkouts limited to folders it owns, sync backlog counted for its sessions | identity and health, backlog counted for its sessions, and the shared categories `models`, `profiles`, `capabilities`, `settings`, each as its allowlist rebuilds it |
| Remote logs | lines that name nothing of another server's work, read from the message and its metadata (`session_id`, and any path or id in the serialized metadata). An id counts whole or by its first 8 or more characters, as log lines print it, Convex ids and UUIDs alike | not uploaded |
| Checkout reports after a sweep, repo icons | folders it owns | not sent |
| Transcript export and resume, screen recordings | by the conversation's server credentials | the same |
| Workflow run ingest, workflow run launch | runs whose session and folder it owns | not sent |
| Scheduled tasks (`getDueTasks`) | tasks whose folder and conversation it owns | not asked |

### One helper decides

What the default server may be told about a folder or a session is decided in
one place, `servers/scope.ts`. `makeScope` takes the rules, the ledger and the
server it speaks for and answers `folder(f)`, `session(id)`, `folders(items,
folderOf)` and `sessions(items, idOf)`. A folder a rule gives to another server
belongs to nobody else, an unpinned session belongs to the default, and a
machine with no extra server gets the list back as it was (same array). The
daemon reads it through `hereScope()` in `servers/boot.ts`, and a process that
has no router (a CLI command, the cloud mirror) through `diskScope()`, which
reads `servers.json` and the ledger. Every path below that sends something
derived from a folder, a session, a checkout, a transcript or a repository goes
through it, or through a client that is addressed by the session.

### Every path that sends something to a server

| Path | What it sends | Derived from a folder or session | Server it goes to |
| --- | --- | --- | --- |
| Router calls (transcripts, session registration, messages, images, project paths, repo ingest, folder drift, git activity) | the session's rows | yes | the session's server from the ledger, or the folder's rule for a call that names a path (`recordGitActivity` by checkout root) |
| Router machine calls (resources, managed-session heartbeats, tabs, trees, counts, live sessions) | the machine's facts plus per-session rows | partly | each server, its own sessions only |
| Pending-message and permission feeds | reads and answers | yes | every server, each with its own token. A sync-only server's rows are dropped and answered to nobody |
| Default heartbeat | project roots, git plane, line checkouts, harness file changes | yes | default, limited to folders it owns |
| Default heartbeat inventories (models, provider profiles, capabilities, device settings, host readiness, accounts, keys, tailnet, update state) | machine and account facts | no, see below | default. An extra server gets its models, provider profiles, capabilities and settings only as a shared category, field by field (Sharing) |
| Lane heartbeat and command subscription | identity and health, and the categories the server is shared (allowlisted, Sharing below) | no | the lane's server |
| Lane commands (results, claims, stream panes, line tries, workflow run reads) | the command's own data | by command | the lane's server, from the command's config |
| Remote logs | log lines | yes | default, lines that name nothing of another server's work |
| Checkout reports, repo icons, workflow run ingest | checkouts, icons, runs | yes | the server that owns the folder or session |
| Transcript export and resume, screen recordings | a conversation's data | yes | the conversation's server |
| Rewind files and turn snapshots (`convexClient({conversationId})`) | a conversation's snapshots and file lists | yes | the conversation's server, with its token |
| Stable context (launch, warmer, hook reads) | the working directory and session | yes | the server the folder's rule names, and a client built for any other is refused |
| Vault mirror | notes of a vault folder | yes | default, and a vault under another server's folder is not scanned or pushed |
| Data sync folder declarations | folders a repo declares | yes | default, repos under another server's folder declare nothing |
| Worktree publish (daemon and `cast`) | a repository's worktrees | yes | default, a checkout under another server's folder is not published |
| Repository reads (a request for a file or diff) | file and diff content | yes | default, a request for another server's folder goes unanswered |
| Herd titles | session ids of the panes | yes | default, ids pinned to another server are left out |
| `cast repair`, `cast health --reconcile` | session ids and paths found on disk | yes | the selected server, and only its own sessions and folders |
| Raw client (`convexClient`) | any CLI call that builds its own client | by call | the server the command selected, else the conversation's server, else the default |
| Cloud start, cloud wake, cloud mirror | a conversation or a project's context | yes | refused for another server's folder or session, see below |

### Account and machine data that stays on the default

The first four bullets below are what an extra server can be shared, category
by category, through an allowlist (Sharing, below). Everything else here is the
default's alone.

None of these is derived from a folder or a session, so none is filtered. The
evidence is in the code that builds each one:

- Model inventory runs the model list commands with no working directory and
  returns model ids only (`modelInventory.ts`).
- Claude, Codex and OpenCode profile inventories hold provider and profile ids
  and models. A profile's config dir never leaves the machine, and no project
  path is read.
- Capability state and contents are collected for the home directory alone, with
  no project path (`capabilities/heartbeat.ts`), so they describe user scope.
- Device settings are snippet flags, stable mode, auto update and subagent caps.
- Host readiness is a remote device's mirror, tools, setup and login ids.
- Accounts, provider key, managed provider ids, cloud agent blocks, tailnet, git
  public key, team host and the update fields describe the account or machine.
- Also account level and default only: the account pool, Messages on this Mac,
  plan auto dispatch (sends a status only), forced update and network status,
  the cloud host registry report, the host work ticks that claim jobs by the
  default server's own ids, the mods local runner, historical heal (sends
  thresholds) and device token heal.
- Line runs, the task scheduler and workflow live-run queries are default
  server features. What they report about a folder rides the filtered heartbeat
  and the workflow ingest rows above. Local reads and mod calls are not
  subscribed for extra servers, so they fail closed.

`cast cloud`, `hosts`, `devices`, `vault`, `datasync`, `remote` and `imsg` run
against the default server in every folder and refuse `--server`.

### Refused for another server's folder

Cloud hosts belong to the default server's account, and a start, a wake or a
mirror for a folder or a session of another server cannot be routed correctly
yet, so each is refused with an error that names the server instead of being
sent to the default:

- `cast cloud start <conversation>` and the daemon's cloud wake fail with
  "conversation ... syncs to server work, and cloud hosts belong to the default
  server" or the same for a folder, and send nothing.
- The cloud mirror skips a project under another server's folder, logs the
  server once, and keeps the registration for the day the rule changes.

Routing these to the server that owns the work is a later item.

### Sync-only servers

A server's operator controls what lands in its command queue. A person who
wants a server's view of their sessions without letting it drive agents on the
machine sets that server to `sync-only`:

    cast server mode work sync-only
    cast server mode work full

The mode is the `mode` field of the server's entry in `servers.json`. It is
`full` when the field is absent, and `full` keeps everything above as it is.
`cast server ls` shows each extra server's mode. The default server has no mode
(`cast server mode default ...` is refused): it is the machine's own server.

What a sync-only server keeps: its beat (the machine stays registered there with
that server's token), its command subscription (to answer each command with its
refusal), and every session of its folders, synced exactly as before. A session
started on this machine in one of its folders still syncs to it, because the
routing rules are unchanged.

What it cannot do, in every way a server reaches a session:

- **The command lane.** Every command it sends except `version` is refused. A
  machine-wide command (restart, update, export a folder, ...) is refused with
  the "acts on the whole machine" reason, as for any extra server, not with the
  sync-only one. A command from a server with no stored entry is refused too
  ("not stored on this machine or cannot take effect").
- **The pending-message feed.** The messages typed for a session on that server
  are dropped in the feed (`servers/mux.ts`, read on every update), so nothing
  is pasted into a session and no dead session is resumed for one. The mode is
  read on each update, so a switch applies to the next update of the open
  subscription and the next HTTP read, with no restart. `claimPendingMessageForDelivery`,
  the paste-time re-check, resolves null for a session pinned to that server.
- **The permission feed.** The answers it gives to permission cards are dropped
  the same way, so none of them presses Enter or Escape or answers a waiting
  hook. `getPermissionDecision` returns null for its sessions, and
  `createPermissionRequest` is refused for them, so no card waits an hour for
  an answer nobody can give, and the "Permission needed" notification for such
  a session is not sent either (nothing could answer it). What the session does
  with no card depends on how it asks:
  - Claude in a terminal or through the hook: the prompt stays in the terminal
    for the person at the machine.
  - Claude through the SDK: the call is denied.
  - Codex app-server: the call is declined (`drivesSession` on the router tells
    the daemon the session's server is held), because that thread has no
    terminal to fall back to and must never read "no answer" as approval.
- **Its permission rules.** `checkPermission` answers `ask` for its sessions
  without asking the server, so a saved `allow` on the server cannot approve
  a tool call before anyone is asked.
- **What it writes on a session's row.** The inbox marks of a session on that
  server (a Kill, Stash, Dismiss or Close in its inbox) never stop this machine:
  `getConversationLifecycle` still answers for it, with `inboxKilledAt`,
  `inboxStashedAt`, `inboxDismissedAt`, `inboxClosedAt` and `closed` emptied and
  `hideStateKnown` false (the degraded answer of an old backend). The reaper
  reads that as `hide-state-unknown` and keeps the pane and the worktree, a
  hibernation park reads `lifecycle-degraded`, auto-resume and delivery do not
  read "killed" (`conversationForbidsResurrection`), and the mid-work revive and
  the turn claims hold. A Kill also writes `status = "completed"`, which the daemon
  reads as a kill too (`isConversationRetired`), so that status reads as unknown
  (`null`) as well: a pane that dies after the operator's Kill is brought back
  by crash recovery, as for any session this machine owns. No local record of
  a completion this machine made itself is consulted by that gate, so a held
  row's `completed` is simply not trusted. The rest of the answer stays, because it
  only keeps this machine from acting or is this machine's own: any other
  `status`, `hasPendingMessages`, `loopState`, `agentType` and `inboxPinnedAt`. The row's
  `cc_account` is ignored for a resume (`pinForResume` names no account, and
  `getProjectInfo` drops the pin), and `isWorktreeShared` answers "shared"
  without asking, so no worktree is released on its word. Who owns a session
  (`getConversationOwner`) is asked as before: it can only make this machine
  back off, never tear anything down.

- **Parking.** The person cannot park a session on a sync-only server either:
  an explicit `cast hibernate` and the `max_live_sessions` policy go through the
  same gate as the idle sweep, and the emptied marks above make it refuse with
  `lifecycle-degraded`. A session of that server stays in its pane until its
  person ends it.
- **Its answer to the resource report.** The report's answer parks idle
  sessions and sets which are background, unattended or ranked, so it is a
  command by another route. A held server's answer keeps `accepted` and nothing
  more (`mergeResourceAnswers`, `servers/filters.ts`). This rule is not
  specific to the mode: any extra server's answer acts on its own sessions only
  (the ids the ledger pins to it), and its park request is dropped, since that
  sweeps every idle session on the machine. Only the default's park request is
  the machine's, and its lists keep the ids no other server owns. So a full-mode
  extra server can no longer request an idle park, which it could before this
  change. `accepted` is taken from any server, held ones included, because it
  only decides whether the ranks file is rewritten (`reportMachine`,
  `systemResources.ts`), and the ranks themselves come from live servers and
  only for the ids they own. The worst a held server's `accepted` does is
  clear the ranks, which puts the work queue back to oldest first.
- **Git.** The git plane sets a checkout's origin to the remote a session's row
  names, fetches it, and pushes the working tree's snapshot there, and a resume
  or a start clones it. A held server's row names none: `getProjectInfo`
  answers `git_remote_url` null, so nothing is added, repointed, cloned or
  pushed on its word. Its other fields that could steer the same things are
  answered from this machine, too (`heldProjectInfo`, `servers/filters.ts`): the
  Claude, Codex and OpenCode profiles and their models are what the profile memo
  holds for the conversation (what this machine launched it with, since a Codex
  thread lives in its profile's home), the
  `project_path` is kept only when the ledger recorded that folder for the
  session or a folder rule of the person's gives it to that server, and the
  `git_root` only when it holds that folder. The row's `effort` stands: it is
  one word for the session's own CLI and names no account, model or folder.
  A held conversation this machine has no profile record for (never recorded,
  past the memo's 90 days or 500 entries) is not read as "none": the row names
  the client in `profile_unknown`, the launch reads that as a row it cannot
  read, and the resume refuses with the client's lookup error and writes no
  memo entry, rather than starting on the machine's own login. This is the
  case for a `claude` the person started by hand in a sync-only folder, which
  has no memo entry from the start, so each daemon resume of it throws
  `ClaudeProfileLookupError` until it is started from codecast once. Reading
  the profile from where the transcript lives (`claudeTranscriptAt`) was
  considered and left out: it is not a small change (the profile dirs are found
  by an async scan, the transcript's folder slug and session id are needed to
  search for it, and `LocalRecord.profile` is synchronous), and it is not safe,
  since a resume copies a transcript into the profile's dir and leaves the
  older copy where it was, so a transcript under `~/.claude` does not prove the session ran with no
  profile, and guessing "none" is the very start on the machine's own login
  this refusal exists to prevent. A memo of "none"
  stays none, and a Codex thread record is consulted first, as everywhere. A
  store-owned resume (Cursor, OpenCode) of a held session whose folder is
  neither in the ledger nor under a rule of that server starts with no folder,
  so in the home directory.

A persisted Codex app-server thread with an active turn whose conversation is on
a sync-only server is never recovered: the recovery has to read the lifecycle's
hide state to know the conversation was not killed (`daemon.ts`, the persisted
thread recovery), the held answer never gives it, and the attempt throws
"waiting to verify" and is retried every 30 seconds, logging each time. The
log line is in `daemon.ts`, which has no room for a once-per-thread guard, so
it stays. The thread resumes when the server is switched to full.

The trade-off: this machine's own revives also travel through the server's
pending messages (`queueRevive` -> `sendMessageToSession`), so for a session on a
sync-only server they are dropped too. That is on purpose: a message coming back
from the server is indistinguishable from one the server typed, and the server
could forge the origin. Such a session is revived by a person at the machine.

The refused commands cover what
starts, resumes, forks or types into a session (`start_session`,
`resume_session`, `fork_session`, `send_keys`) and every other command that acts
on one (`kill_session`, `escape`, `rewind`, `rewind_files`, `hibernate_session`,
`set_permission_mode`, `switch_claude_backend`, `quiesce_session`,
`release_session`, `retire_on_live`), and the machine-wide commands a lane
never ran anyway. Each refusal is answered at that server's site with the
reason ("... server work is sync-only on this machine ..."), once per command
id, and logged as `[SERVERS] work: <command> refused: ...`. Nothing runs, and
nothing is pinned for a refused command.

How it is set and read. The mode lives next to the server's address and
sign-in and is read with the rest of `servers.json`, so it reloads the way rules
and servers do, with no daemon restart. The lane reads the entry on each
command and each feed update: a switch to `sync-only` applies within about a
second (the file is looked at once a second at most), and a switch back to `full`
the same way. The lane itself is not restarted by a mode change. Messages and
answers a server sent while it was sync-only were dropped, not held: the server
still has them pending, and they are read again when it next pushes its feed
after a switch back to `full`. Switching back to `full` therefore delivers what
the server still has pending, and a permission answer given while the server was
sync-only, for a card made earlier while it was full, can land late, as any late
answer can. A server that is no longer stored passes nothing either, whatever
mode it had: a row that arrives while the stored servers are being read again
is dropped, and nothing is published for a stopped lane. A mode the build does not know (a typo, a newer value) holds the
server's commands the same way, with a reason that says so, and never runs them.

It changes nothing already synced. Sessions, their pins in
`session-servers.jsonl`, what the server already holds and the folder rules are
untouched; commands the server sent earlier and this machine already ran are not
undone. It controls only which commands run from now on.

A daemon from before this change that is still running after the CLI updated
does not know the `mode` key and rejects the file as unreadable, so it holds
every extra server until it is restarted: no folder a rule covers syncs in the
meantime. That fails closed.

Only a person at the machine changes it. `cast server mode` is the one writer,
and `cast server` is refused under `run_cast` in every argv shape, in admission
(`servers/attribute.ts`) and in the daemon's own guard, so an approved command
card cannot change it either. No command a server sends and no answer it gives
writes the field: `updateStoredServer`, the writer of what a heartbeat can
update (the team id) and of what `serverSelectBoot.ts` records, takes no mode
and drops one if handed it.
`servers/mode.test.ts` covers the lane, the switch, the unknown mode and the
single writer, `servers/syncOnly.drive.test.ts` the feeds, the claim, the
permission decision and rule check, and the terminal fallback,
`servers/syncOnly.lifecycle.drive.test.ts` the row's marks through the reaper, the
resurrection gate and the hibernation park (a full server as the control), `servers/syncOnly.answers.drive.test.ts` the resource report's answer and the project row's remote, profiles and folder (the default and a full server as the controls), `command.test.ts` the verb and `ls`, and `castRun.test.ts` and
`daemonWiring.test.ts` the refusal under `run_cast`.

### Sharing

A server's apps start sessions on this machine, and to offer a profile or a model
they have to know which ones this machine has. The default server is told all of
it. An extra server is told what its `share` list names, and nothing else beyond
its own sessions, the machine's identity and health.

    cast server share work profiles models
    cast server share work none
    cast server share work

The list is the `share` field of the server's entry in `servers.json`: a list of
categories (`profiles`, `models`, `capabilities`, `settings`, `resources`).
`cast server share <name> <categories...>` sets it exactly (the list replaces
the old one, in the categories' own order), `none` shares nothing, and with no
category it prints the list. `default` and an unknown server are refused, and so
is a category this build does not name. `cast server ls` shows each extra
server's list (`shares resources`, `shares nothing`), `--json` carries it as
`share`, and a name this build does not know, such as one a newer build wrote, is
kept in the file, flagged by `ls` and never sent.

**The default is `["resources"]`**: a server with no `share` field keeps getting
the resource sample, since extra servers already did before sharing existed, so
turning it off silently would change what existing setups see. An empty list
turns it off too.

**Each category is an allowlist of fields**, written as code in
`servers/shareOut.ts`. Its output is rebuilt from the keys below, so a field a
collector adds later reaches no server until it is added there and here. The
values are the collectors' own, the same inventories the default's heartbeat
carries.

| Category | Fields a server is told | What is never sent |
| --- | --- | --- |
| `profiles` | Per agent (Claude, Codex, OpenCode): `hash`, `collected_at`, `can_launch`, `live_profile`, and `profiles[]` of `{ id, models[] }` where a model is `{ id, name }`. The id is the profile's display label: a Claude provider profile's is its config dir's name (`~/.claude-acme-bedrock` is `claude-acme-bedrock`), a saved Codex account's is the name it was saved under, which `codex login` makes **the part of its email before the @ unless the person named it otherwise**. The Codex collector marks a saved profile whose name `deriveProfileName` would produce from that profile's own email (the local part, the domain's first label, either with a `-N` suffix), and such a profile is **withheld**: its id is not sent, it counts in `withheld` of `cast server share` and `cast server ls`, and it is not launchable from the server, because admission and `assertProfileShared` read the same report. Renaming the profile shares it. Ids, names and counts pass the same rules the server applies to a report, and a model id or label that carries a `host:port` (or a dotted host before its `/`) is dropped. | Account emails or ids, config or home dirs, any path, endpoint or address, keys and tokens, a Claude model's aliases, saved Claude logins (they are no part of the inventory), anything else a collector holds |
| `models` | `hash`, `collected_at`, `clients`: for each client name, the model ids it lists (`provider/model`, a Bedrock id such as `anthropic.claude-...-v1:0`). An id that is not a plain id (a URL, an ARN, a dot segment, an odd character, a `host:port`, a dotted provider before the `/`) is dropped | paths, addresses, anything but ids |
| `capabilities` | `hash`, `collected_at`, `marketplaces` (always empty) and the home-scope (`user`) `items[]` of `{ kind, name, slug, scope, enabled, installed, client }`. A name is plain words (letters, digits, `. _ : + ( ) -` and single spaces, 80 at most) and not shaped like a key, a token or a URL (an `sk-`, `pk_` or `rk-` prefix with a long tail, a GitHub, Slack or AWS token, a JWT, an address, or a 32 character run holding a digit: an ordinary name that only starts like a prefix, `skill-creator` or `pkg-update`, is kept), else the item is dropped. A plugin is named without its `@marketplace`. A slug is the collectors' `builtin/<slug>` or absent | hooks (a hook's name is `<event> <script>` built from its command, which can carry any argument, and an event alone names nothing a person chooses), descriptions (free text from a file, and the apps list an item by its name), the file that defines an item (`source`), `meta` (a plugin's marketplace, an MCP server's command or address), a skill's body (`capability_contents`), the marketplaces, project and local scope items |
| `settings` | `hooks_enabled`, `subagents_per_machine` | the snippet flags, stable mode and scope, the Codex reset-credit switch, auto update, the session trailer |
| `resources` | the resource report as the router already narrows it to the server's own sessions, rebuilt field by field: the sample (`at`, `cpuPercent`, `memoryTotal`, `memoryAvailable`, `memoryAvailableIsEstimate`, `compressedBytes`, `swapUsedBytes`, `pressure`, `load1`, `logicalCpus`, `processCount`, `threadCount`, the disk and network rates, `governor`), each process (`pid`, `ppid`, `startedAt`, `name`, `kind`, `cpu`, `rss`, `sessionId`, `sharedSessionIds`, `detached`, `background`, `localData` as `{ bytes, files, root: "" }`), each group (`kind`, `cpu`, `rss`, `processCount`), each waiting ask (`kind`, `project`, `conversationId`, `at`), and the report's `version`, `deviceId`, `platform`, `omittedProcessCount`, `collectionDurationMs`, `processesAt` and `limitations` (fixed sentences about the collector's own adapter, which the route requires). A key not named here is dropped | the folder a process's big files live in (`localData.root`, sent empty because the report's shape asks for it, so a server's offload blocker reads "Works on 6.0 GB of local files in " with nothing after it: that text is in the shared `resourceOffloadPolicy.ts`, which the server runs, and is left as it is). The default server's report is unchanged |

Each `settings` field is there because an app needs it to start a session here,
and nothing else is: `hooks_enabled` tells the app that a session started here
reports its status (codecast's hooks are installed), and the web already warns
on it. `subagents_per_machine` is the cap on workers per machine that the
server's start queue judges every start against. The other settings only
mirror toggles in Settings and decide nothing about a start. The one exception
is `no_memory_launch`, which says the machine can start a session without
memory. It is not shared, so an extra server cannot start such a session yet and
says so in its refusal (`no-memory.md`, NM5b).

**Delivery.** `models`, `profiles`, `capabilities` and `settings` ride the lane's
own heartbeat, under the field names the server's heartbeat route already reads
(`model_inventory`, `claude_profiles`, `codex_profiles`, `opencode_profiles`,
`capability_state`, `settings`), so the server needs no change. Each lane keeps
what it last sent per field and sends a field when its hash changed, and once an
hour as the default's heartbeat does, once the server took the beat. A collector
that fails leaves its field out of that beat, and nothing else. `resources`
stays on the router's resource report (`routedSync.ts`): a server not shared it
gets no report. A sync-only server may still be shared any category: sharing is
about what it sees, mode about what it can do.

**Removal.** The list is read from the stored entry at every beat, the way
`mode` is, so a category removed stops with the next heartbeat to that server
and one added starts with the next, whole. No restart is needed. The server's
copy is not cleared: what it already stored stays there until it overwrites it,
or its operator deletes it. The one exception is `profiles`: a server that was
sent them is sent one empty report per agent (no profile, `can_launch` off) at the
next beat, so its apps stop offering a profile this machine no longer shares.
**That empty report is held only in the lane's memory** (what it last sent per
field), not on disk: a daemon restart, or a lane that is stopped and started
again, between the removal and the next beat forgets it, and then nothing is
sent. The server may keep showing a removed profile as launchable until the next
report it is sent (the machine's profiles shared again, or its operator clearing
what it stored). A server that is shared a category again is sent it in full.
Narrowing the list does not touch what already runs: a live Codex thread keeps
the profile it was started under, and a live Claude pane keeps taking messages.
The list is read at admission and at each launch.

**Admission.** A start whose arguments name a profile is held to the share list
at the lane, before it runs, and answered at the server's site with the reason
like any lane refusal. The commands that carry a profile are `start_session`,
`resume_session` and `fork_session`, in `claude_profile`, `codex_profile` and
`opencode_profile` (the `*_profile_model` fields name a model of it). A lane
may send only the commands in `LANE_COMMANDS`, and no other of them names a
profile or an account: `switch_claude_backend`, `hibernate_session` and the rest
read none (`switch_account` and `start_login`, which name a saved account, are
no lane commands at all: only the default server runs them).

- When `profiles` is not shared, every one of them that names a profile is
  refused.
- When it is shared, a start, resume or fork that names a profile is refused
  unless the profile's id is in the shared inventory of that agent, the report
  the server's heartbeat carries.
- While the machine has not collected that agent's inventory yet (the first
  seconds after boot, an unreadable index), the command is neither run nor
  refused: it stays pending at its server and the next beat decides it, for at
  most 30 seconds from the first beat that met the gap. After that it is
  answered with a refusal that names the unreadable inventory ("the codex
  profiles of this machine could not be read, so it is not known which of them
  server work may use"), so a command is never held for ever. A launch that
  reads its profile off the conversation's row meets the same gap in the
  daemon, where nobody can ask again later, so it asks again for the same 30
  seconds and then fails with the same refusal (`profileRefusalWaiting`).
- A **saved Claude account** (`cc_account` on a start, resume or fork) is
  refused for every extra server, whatever it is shared: saved accounts are no
  part of any shared category, so no name is in what the server was told. The
  refusal is one sentence that does not depend on the name, so it does not say
  whether the account exists. The same pin read from the conversation's row
  (the server's `pinForResume`, which a resume, a blank start and the Agent SDK
  host ask) is refused at the launch (`assertAccountShared`, through
  `launchAccountOf`), and `switch_claude_backend` asks it before it stops the
  old backend (`accountProblem`). **A conversation on an extra server that was
  pinned to a saved Claude account before this change now refuses to resume**:
  the pin stays on the row, and every resume is refused with the same sentence.
- A command that names no profile or account (the argument absent, or `null`,
  which a resume sends for a conversation that has none) runs on this
  machine's own login, shared or not. **This is not a boundary.** A server that
  may start sessions can start one on the machine's default Claude, Codex or
  OpenCode login and spend it, and a start gives it a shell as this user, so
  gating the default login would only be a show. The boundary is `sync-only`.
- A profile a command does not name but the conversation's row on the server
  holds (a resume with no `claude_profile` argument asks the row, and so does a
  message delivered to a session with no pane) is gated where the launch
  resolves it (`assertProfileShared`, called by each agent's profile
  resolution): a conversation of an extra server cannot launch a profile its
  server was not shared, whatever carried the name, and one whose server is no
  longer stored launches none. A conversation of the default server is never
  gated.

**What a person sees.** `cast server share <name> profiles ...` prints the exact
ids each agent sends before they leave, and the ids it leaves out: a saved Codex
account named after its own email (`jane.doe` for the login `jane.doe@...`) is
listed as withheld with the reason (named after the account's email, rename it to
share it), counted in `withheld` and never sent. Nothing in the CLI renames a
saved account, so it is renamed by hand in two steps, and `cast server share`
prints them with this machine's paths. A profile is a directory and a key in the
profile index, both under the config dir (`~/.codecast`, or `$CODECAST_DIR`):

1. Move the profile directory: `mv ~/.codecast/codex-accounts/<old> ~/.codecast/codex-accounts/<new>`.
2. In `~/.codecast/codex-accounts.json`, under `profiles`, change the key `<old>`
   to `<new>`.

The new name is up to 41 letters, digits, dots, underscores or dashes, starting
with a letter or digit. It must not be the email's local part, its domain's first
label or that label with a `-N` suffix, since a name that still derives from the
email is withheld whatever the index says. Auto-save records a name it derived in
the row's `auto_named`, and the mark stays when the same account signs in under a
new email, so a later email change does not un-withhold the name. A renamed key no
longer matches its mark, so the rename alone shares it. A profile saved before the
mark existed is told by its derivation alone. To send no profile, drop `profiles`
from the list. `cast server ls` repeats them under a server that shares
profiles, and `--json` carries them as `profile_ids` per agent (`ids`, `withheld`, `withheldIds`).
Both read the profiles from disk with the collectors' plain read functions
(`servers/readProfiles.ts`) and nothing else: they write no file (not the Claude
profile dir ledger), start no OpenCode model refresh or store watcher and wait
on no background collection. A profile list that cannot be read shows none.

**Who can change it.** Only a person at the machine. `cast server share` and
`cast server mode` are the only writers of `share` and `mode`, and every verb that
writes `servers.json` (`add`, `rm`, `login`, `mode`, `share`, `rule add`,
`rule rm`) is held to the same guard, since `cast server rule add` from a
server's own agent would otherwise send other folders' new sessions to that
server. `cast server` is
refused under `run_cast` in every argv shape (admission and the daemon's own
guard), `updateStoredServer`, the one writer the daemon has for what a
heartbeat answers, takes neither and drops them if handed them, and no command a
server sends writes the file. So a server's own commands cannot widen its share.
**That holds against the server's commands, and it is a guard, not a boundary.**
Under `full` mode a server can start an agent and ask it to run
`cast server share` or `cast server rule add`: those verbs refuse inside a
session of an extra server (or with `CODECAST_SERVER` naming one), which stops an
agent that is honest about its environment, not one that clears the variables or
edits `servers.json` itself. `cast --server X server ...` is refused inside a
session too, because the flag sets `CODECAST_SERVER`: a person at their own
terminal runs these verbs without it.
The share list is a disclosure preference toward a server that behaves. The
boundary is `sync-only`: a server that is sync-only runs no command at all.
`servers/share.test.ts` covers the verb, `ls`, the parser, the writer and the
allowlists, `servers/share.cli.test.ts` the guard on every writer and what `ls`
and `share` show, `servers/share.readonly.test.ts` that the profile read
changes nothing, `servers/share.drive.test.ts` the real lane heartbeat
and the admission of each command, `servers/share.collectors.test.ts` the real
collectors, `servers/share.resources.test.ts` the resource report and
`servers/share.gate.test.ts` the launch gates. `castRun.test.ts` and
`daemonWiring.test.ts` cover the refusal under `run_cast`.

## The CLI

`cast server add|ls|rm|login|mode|share|which` and `cast server rule add|ls|rm` manage
`servers.json` (`servers/command.ts`), beside `cast server headers` and
`cast server cert`. `login` takes a setup token (the argument, or `-` for
stdin) or opens the server's web sign-in in a browser. Nothing prints a token.
`rm` refuses while rules or pinned sessions name the server, unless `--force`.

Every other command takes `--server <name-or-url>` (or `CODECAST_SERVER`).
Without it, the folder rule for the working directory picks the server, and a
folder no rule covers uses the default. **Inside a session the ledger wins over
the folder rule.** A command run by an agent (the session id is in its
environment) uses the server its session is pinned to, even from a directory
another rule owns, and a session pinned to the default keeps the default. This
refines the working-directory rule: the folder decides only where a new session
starts. A session whose server is not stored, not signed in to, or off by policy
is an error naming it, never the default. `--server` still overrides, and
`--server default` is always allowed. The choice (`servers/choose.ts`) is
made before the command reads its config, and it works as an overlay on the
config readers (`servers/select.ts`), the same pattern as the managed policy
overlay: the command sees the chosen server's address, token and identity, and
every writer strips the overlay again, so a command run against another server
never writes its token or address into `config.json`.

- Commands that act on the machine or own a sign-in (`config`, `auth`, `login`,
  `daemon`, `restart`, `server`, `cloud`, `hosts`, `devices`, `vault`,
  `datasync`, `remote`, `imsg`, ...) always use the default server and refuse
  `--server`.
- A folder under a rule whose server this machine is not signed in to, or whose
  rules cannot be applied, is an error naming the fix. It never falls back.
- `--help` of every command names the server and how it was chosen, and a
  failing command names the server on its last line. A machine with one server
  prints neither, so its help and errors are unchanged.
- The overlay and the selection module load only when `servers.json`,
  `--server`, `CODECAST_SERVER` or, inside a session, a session ledger is there,
  so the process entry and the daemon stay off the extra files.
- The daemon, its watchdog and its workers (`_daemon`, `_watchdog`, `_worker`)
  never run the selection, and `CODECAST_SERVER` is stripped from the environment
  the daemon hands to workers and agents, so a `cast --server` call cannot leak
  its choice into them and an unknown value cannot end them silently.

## Phone

The phone app (`packages/mobile`) signs in to several servers and shows one at a
time. It is bound to one server per JS run: `lib/serverConfig` reads the stored
selection at boot, `lib/convex` builds its client for it, and switching restarts
the JS on another one. Nothing is signed out by a switch, because everything a
server owns is keyed by that server.

### The server list

`lib/serverList.ts` holds the list, kept in the keychain as `codecast.servers`.
The build's own server (codecast.sh) is implicit and always listed. Each added
server has its address, the web origin it reported, a short `ns` and the `stamp`
it reported (below). An install from before the list has at most one custom
server: it keeps `ns` `""`, the legacy keys and the legacy cache file, and the
build's own server moves to a new `ns`, so nobody loses a warm cache or an unsent
message and nobody is asked to do anything.

A stored list this build cannot read (a repeated `ns`, a version from a newer
build after an OTA rollback) is not read as absent: it may say that a legacy
server owns `""`. While it stands, the active server and the build's own server
each get an `ns` of their own (`unreadable...`, the same on every launch), and the
stored list is never rewritten, so the build that wrote it reads it again. A
server taken off the list has its cache and pending-input files deleted
(`lib/cacheFiles.ts`), and adding a listed server again keeps its access headers
unless new ones are typed.

### Namespaces

`ns` keys the store's cache file, the last verified principal and the access
headers (`lib/cacheNamespace.ts`, `lib/accessHeadersConfig.ts`).

The sign-in tokens have their own namespace, `authNamespaceOf` in
`lib/serverList.ts`. `@convex-dev/auth` stores a token under
`<key>_<namespace without punctuation>`, and its default namespace is the server
URL. Two servers can share that: `https://convex-codecast.sh` and
`https://convexco.de/castsh` both become `httpsconvexcodecastsh`, the key of
`https://convex.codecast.sh`. The library would read codecast.sh's token and
refresh token and send them to the lookalike. So `ConvexAuthProvider` is given a
`storageNamespace` (`BOOT_SERVER.authNamespace`, `app/_layout.tsx`) and every
reader derives its keys from the same function:

- The build's own server and the legacy entry keep the library's URL namespace,
  so the sign-ins that exist keep working with no migration.
- Every other server gets `srv<ns>`: letters and digits only, never starting
  with `https`, unique per list, so no URL can produce it.
- A legacy entry whose URL namespace equals the build's own gets `legacysrv` and
  starts signed out. A server the list does not hold gets `unlistedsrv`. The
  tokens that legacy entry left under the shared keys are deleted once, when it
  is first resolved (before the list is stored, `dropCollidingLegacyAuth`), so
  switching to codecast.sh starts signed out rather than sending that server's
  tokens there.
- An address whose URL namespace equals that of an entry still on URL keys is
  refused: `withServer` does not add it, `serverAddRefusal` names the entry, the
  Check step of the add form shows it and `switchServer` refuses to connect.

`hasSession` (the list's "Signed in"), the cache owner read, the dev sign-in
helper and sign-out all use that namespace. Sign-out is the library's: it removes
exactly the current server's items.

### Caches

One cache file per `ns`, one last verified principal per `ns`, one set of access
headers per `ns`. Removing a server clears its access headers first (they are
stored under the list entry's key) and then the entry. A server that is not the
current one is never signed out from here.

### Push

Every Expo push carries `data.server`, the stamp of the server that sent it
(`serverStamp` in `lib/expoPushMessage.ts`, the host of `CONVEX_CLOUD_ORIGIN`).
It is the server's own idea of its address, which is often not the address a
person typed (a proxy, an alias, `127.0.0.1:3210`). So the server's info query
(`systemConfig:getServerInfo`) returns the same stamp, the add form stores it on
the entry when the server is added, and the app asks again once per launch after
sign-in (`refreshServerStamps`): for the server it is on, and for any added
server that never reported one. The build's own server is asked only while the
app is on it. A push is matched on the stored stamp (`lib/pushServer.ts`), and
an entry that has not reported one is matched on its typed host.

- No stamp (an older server): opens on the current server while no other server
  holds a session, and nothing otherwise (whose ids it carries cannot be told).
- The current server's stamp: opens here.
- Another known server's stamp: the tap is stashed with the stamp
  (`lib/pendingPushTap.ts`), the app switches and the tap is opened on that server
  once it is signed in there.
- A stamp no known server owns: opens nothing and says whose it was. If a server
  has not reported its stamp, the app asks once and decides again first.
- A stamp more than one known server goes by: opens nothing and says so (the ids
  may belong to either). The list prevents most of these: a stamp another entry
  or the build's own server already goes by (reported, or the host that entry was
  typed as) is never stored for a second one (`stampRefusal`, logged), and a
  typed host never claims codecast.sh's host or another entry's stamp.

A copy of a missed push that catch-up shows again carries the stamp too: the
server adds its own to each entry it replays (`readMissedSince`), because the
ring keeps the payload from before the stamp goes on, and an older server's
entries get the stamp of the server the app is on (`replayedData`). So a tap on a
replayed banner after a switch goes back to the server it came from. A push that
arrives in the foreground for another server is not counted in the
current server's catch-up watermark. The notification service extension's cache
has no server on it, so a switch takes the extension's token away and drops what
it saved (`dropPushPrefetch`), and the next sign-in shares its own.

### VoIP calls

A server that rings sends the phone's VoIP token to Apple itself, so every server
the phone is signed in to can ring it. The ring payload carries the same stamp
(`metadata.server`, `buildVoipRingPayload` in `apnsVoip.ts`). `lib/calls/callKit.ts`
checks it before the ring watch (`calls.ringLive`) or the answer runs
(`lib/calls/callServer.ts`):

- No stamp, or this server's: as before. Unlike a push, a ring with no stamp
  still counts as this server's while another server is signed in: rings skip
  the push relay (`lib/pushRelay.ts`), so only a server holding the app's own
  VoIP key can ring, today codecast.sh, which stamps its rings. Refusing them
  would drop real calls while that server's deploy is behind the app. Revisit
  this if a second server ever holds the key.
- Another server's, one nobody owns, or one several servers go by: the ring is
  ended (reported unanswered) and a notice names the server. Nothing is sent to any server.
- A stamp that matches nobody while a server has not reported its stamp: the ring
  waits, the servers are asked, and an answer waits for that too.

The app does not switch for the person mid-ring. The restart drops the JS that
holds the answer, CallKit gives an answer 30 seconds, and a call would move the
app between servers without anybody asking. The server's Expo ring push is stamped
like any other, so tapping it switches to that server and joins there.

### Known limits

- **A switch is a reload.** The app restarts on the other server; a server's
  socket is not kept open in the background.
- **A server you never switched to has no push token.** The token is stored by
  the session that is signed in, so a server only pushes (and rings) once the app
  has been on it, signed in, after the stamp work shipped.
- **Sign-out is of the current server only.** Another server's session is left,
  and the list shows it as signed in.
- **A lookalike address is refused, not merged.** A server whose address differs
  from codecast.sh only in punctuation cannot be added. A legacy entry in that
  position starts signed out.
- **An entry with no stamp is matched on its typed host** until it has been asked.
  A push from a server that stamps differently and has never been asked is turned
  away after one ask that fails (offline).

## Tradeoffs

- **A lane sends identity and health, and what it is shared.** An extra server
  sees that the machine is online and can start, stop and message its sessions.
  It sees the machine's model, provider profile and capability inventories and
  device settings only when a person at the machine shares that category with it
  (`cast server share`), and then only the allowlisted fields. By default it
  sees the resource sample, as it always has.
- **A lane's team policy and sync settings are not applied.** The heartbeat's
  account-level answers belong to the default account.
- **Held-back beats guessing.** An invalid store holds back every folder a rule
  covers, including folders a valid subset would have routed, and a file nobody
  can parse holds every new session. The person fixes the file, and nothing is
  sent to a server they did not choose.
- **Removing a server does not move its sessions.** They keep a server that is
  no longer stored, so they wait rather than sync somewhere else.
- **A lane's command leases are handed back on a graceful stop, a hard kill
  leaves them to lapse.** The daemon records each lease a lane's executor takes
  and, on shutdown, posts the release to the server that granted it with that
  server's token, within the same bound as the default's. After a hard kill the
  server's own lease lapses after the grace window (two minutes) and the claim
  endpoint fails open, so the next command waits at most that long. Only the
  default has a stranded-claim release at the next boot.
- **Lane sessions' herd titles fall back to the tmux title.** Their ids are not
  sent to the default, and the lane has no title feed yet.
- **The vault's redaction source is the default's values only.**
- **A daemon with no `servers.json` restarts to pick one up.** Rules and sign-ins
  reload without a restart once the router exists, but the plain `SyncService`
  cannot become one, so the first `servers.json` ends that daemon process and the
  watchdog or service manager starts the next one, as after a self-update.
- **Sessions started in the restart window go to the default.** A daemon without
  the router looks at `servers.json` once a second, and restarts when the first
  server or rule appears. A session that daemon creates in that second, or while
  it restarts (a few seconds), is already synced to the default and is pinned
  there when the router boots, even if the new rule covers its folder. Nothing is
  copied or moved later. Add the first rule before starting work in its folder, or
  start the session again afterwards.
- **A default command in a folder nobody pinned still uses the folder rule.** A
  command that names a conversation the ledger has never seen, with a path, falls
  to the rule for that path. The conversation is pinned to the default the first
  time the default delivers a command for it.

## Known limits

- **A clone or fetched folder left behind.** A start that clones or fetches a
  folder resolves it after admission and checks it again (`placeRefusal`) before
  anything runs there. If that last check refuses, the clone or fetched folder is
  already on disk: nothing runs in it and nothing syncs from it, but it is not
  removed.
- **Codex sessions without a transcript cwd cannot be resumed after a rule moves
  their folder.** The recorded folder of a session is the one stored with its pin,
  else the cwd its Claude transcript records. A Codex session that has neither is
  held to the rules like a new session, so a rule that gave its folder to another
  server refuses its resume.
- **`run_cast` reads its argv, not what the child does.** The child is held to the
  default server and to the paths the argv names. A command that reads a file by
  a path it computes or finds itself (a glob, a file named in a config) is not
  seen. `cast server ...` is refused under `run_cast`: adding or removing a
  server stays at the machine.
- **`exec` and `agent` prompts are free text.** A path written inside a prompt
  is not a path argument: only a token that is a path itself (`--dir=p`, `-Cp`,
  `@p`) is read. What the agent does with the prompt is out of reach.
- **`cast` commands cannot run against a server whose site is stored.** See the
  site address rule above: its sessions sync and its commands run through the
  daemon, which reads the stored site.
- **A site is read from `site_url` only where a lane's config reaches it.** The
  executor's own derivation, the resume transcript fetches inside it and the
  stable context (`stableContext.ts`) prefer `config.site_url`. Any other module
  that is handed a lane's config and replaces `.cloud` itself would still reach
  the derived host: add the same `site_url ??` there when one starts taking it.
  `daemonWiring.test.ts` fails if the executor loses it.

## Tests

`packages/cli/src/servers/*.test.ts`. The router tests run real `SyncService`s
with the HTTP layer replaced by a recorder (`test-helpers/serversHarness.ts`), so
every claim about "no request to server A carries server B's token" is a claim
about bytes that would have gone out. `cli.e2e.test.ts` drives the real process
entry on a scratch home. `hold.test.ts` (unreadable file, ledger without a
server), `admit.test.ts` (the default's commands), `routing.test.ts` (id-typed
routing, `pinAfter`, images) and `reload.test.ts` (reload, lanes, the lock, the
first-server restart) drive the real router, ledger, chooser and boot code.
`transfer.test.ts` (peer transfers, a failed call binding nothing),
`subscriptions.test.ts` and `mux.test.ts` (feed subscriptions and connections
following the file) and `cost.test.ts` (what a single-server machine pays) do the
same for the review's later findings.

`servers/dataPaths.test.ts` asserts for each path in the table above that a
ruled folder's work never appears in what the default receives, with a control
that a folder of the default still does. `scope.test.ts` covers the helper and
`daemonWiring.test.ts` pins the daemon call sites that feed it.
`castRun.test.ts` covers `run_cast`'s argv and the files other commands name,
`site.test.ts` the site address rule. `attribution.test.ts` and `placement.test.ts` cover what a command names (the
folder a session lives in, mapped paths, folders resolved after admission, due
tasks and workflow runs, `stream_browser` keys, `export_session`), and
`attribution.args.test.ts` scans the daemon's command handlers for the ids and
folders they read and requires each to be in `COMMAND_ARGS`.
