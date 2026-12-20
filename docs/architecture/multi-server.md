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
| Extra servers, rules | `servers.json` (0600) | Each entry has its own `url`, `auth_token`, `user_id`, `team_id`, `web_url`. |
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
  server that holds the file.
- **Lanes** (`servers/lanes.ts`) give each extra server its own presence: a
  30 second heartbeat carrying identity and health only, and a subscription for
  the commands that server sends. A lane command runs through the daemon's own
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
| Messages waiting for local sessions, permission answers | its feed | its feed, own token |
| Message status, image offload and download | by id | by id (router, remembered ids) |
| Commands, command results, command claims | heartbeat, subscription, poll | lane heartbeat and subscription, lane config |
| Machine resource snapshot | machine sample, unattributed processes, its sessions' processes | machine sample, its sessions' processes |
| Managed-session heartbeat batch, tree snapshots, message counts, local mirror activity, live sessions | its sessions | its sessions |
| Browser tabs | its tabs, and an empty report so stale rows clear | the same |
| Heartbeat | full beat, with project roots, git plane and line checkouts limited to folders it owns, sync backlog counted for its sessions | identity and health, backlog counted for its sessions |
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
| Pending-message and permission feeds | reads and answers | yes | every server, each with its own token |
| Default heartbeat | project roots, git plane, line checkouts, harness file changes | yes | default, limited to folders it owns |
| Default heartbeat inventories (models, provider profiles, capabilities, device settings, host readiness, accounts, keys, tailnet, update state) | machine and account facts | no, see below | default |
| Lane heartbeat and command subscription | identity and health | no | the lane's server |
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

## The CLI

`cast server add|ls|rm|login|which` and `cast server rule add|ls|rm` manage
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

- **A lane sends identity and health, not inventories.** An extra server sees
  that the machine is online and can start, stop and message its sessions. It
  does not see the machine's model, provider or capability inventories, which
  would repeat the default account's data on every server. A later change can
  add them per lane.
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
