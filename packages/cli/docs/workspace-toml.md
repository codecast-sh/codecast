# `.codecast/workspace.toml` reference

The manifest describes how `cast workspace acquire` turns a fresh git worktree
into a working environment. Every field is optional: detection fills in what it
can infer from lockfiles and conventional files, and the manifest overrides it.

Generate a starting point with `cast workspace init`, which writes the detected
values into the file.

Precedence is per field. A field the file sets non-empty replaces detection's
value for that field; a field the file omits keeps detection's.

## `[setup]`

Four lists run in order after the worktree is created: `copy`, then `install`,
`generate`, `migrate`. `share` is not a command list — it is applied before all
of them, right after `git worktree add`.

```toml
[setup]
copy = [".env", ".env.local", "certs"]
share = [".venv"]
install = ["bun install"]
generate = ["bun run codegen"]
migrate = ["bun run db:migrate"]
```

### `copy` — gitignored files the worktree gets its own copy of

Paths relative to the main checkout. Use it for the files a worktree must own:
`.env`, credentials, local certificates. A missing source is skipped, and a file
already present in the worktree is never overwritten.

A written list is the whole list: `copy = []` copies none of the files
detection would pick. Leave the key out to keep detection's list (the `.env`
family, or `.wt-setup-files`). The other `[setup]` lists still read an empty
array as missing. Agent context files (`CLAUDE.local.md`, `.mcp.json`, an
untracked skill) are added to any list, an empty one included. The daemon's
older fallback route (a plain `git worktree add`) follows a written list too,
whatever its length, and copies nothing when this file is there but cannot be
read; only with no file, or no `copy` key, does it take `.wt-setup-files` or
the `.env` family.

`cast ws heal` copies by the list the project names at the time of the repair,
read from this file (or, for a worktree a cloud start made, the input the start
sent), not by the list saved when the worktree was made, so a file the project
stopped naming does not come back. Its setup commands, ports and env stay as
saved. When the file cannot be read, the repair copies nothing, says which file,
and goes on. A repair never removes a file already in the worktree.

The repo-root `.wt-setup-files` convention is still the include list: when that
file exists, detection reads its lines (one path per line, `#` comments allowed)
into `copy`. Write the manifest's `copy` only to override it.

On macOS the bytes are cloned rather than written. APFS gives the worktree a
copy-on-write view of the same blocks, so copying a large credential directory
costs no time and no disk. A filesystem without reflinks — and every other
platform — falls back to a plain copy, so behaviour is identical either way.

### `[setup.starter]`: a tracked file a new worktree starts from

A private file that no worktree should get a copy of, and the tracked file each
new worktree gets in its place:

```toml
[setup.starter]                    # private file = tracked file it starts from
"app/.env" = "app/.env.worktree"
"app/.env.local" = ""              # a file with one comment line
```

A starter path is never copied from the main checkout: `copy` and
`.wt-setup-files` drop it in any spelling (`./app/.env`, `app//.env`, and any
case on macOS), a copied folder leaves it and any link leading to it out, and a
cloud start, a session move, a live sync and `cast sync` leave it on its own
machine in both directions. Like the built-in leave-behind list, they are
matched by the end of their path there, so a starter at the top level, such as
`.env`, also holds back every file of that name in subfolders during moves and
sync. A path counts when any manifest at hand names it:
the main checkout's, the checkout acquire runs in, a cloud start's input, or
the one a workspace's record saved.

The file is written by `cast ws acquire` (also with `--skip-setup`), a pool
claim, `cast ws heal`, deploy trees, the folders Land works in and the scratch
trees codecast makes for evals and reviews. Its bytes come from git, never from a file on disk: the new
tree's commit, or HEAD of the main checkout when that commit lacks it. A source
in neither, or one that is not a regular file there, refuses the tree. Every
path is checked before the first write:

- a parent folder that is a link, or a folder at the path, is refused; a path
  whose folder the tree does not have is skipped;
- a regular file already there stays as it is;
- a link (one a checkout hook made, say) is replaced in a tree that was never
  ready. In a tree that was, attaching to it leaves the link and names it, and
  heal and deploy refuse before they change anything. `cast ws starter <name>`
  replaces it on purpose;
- the file is written beside the path with mode 600 and renamed over it, so a
  write never goes through a link.

The main checkout never gets a starter, nor does a clone a session move finds
already on the host. Acquire prints one line naming the files it wrote, never
their contents. A starter path inside a `share` entry is refused, since the
link would put the write in the main checkout.

`cast ws acquire` refuses a manifest that cannot be read, one with a key
`[setup]` does not know included. The daemon then falls back to its older plain
`git worktree add`, which copies no setup file from such a repository. A
repository with `[setup.starter]`, or whose unreadable manifest speaks of
starters, never takes that fallback, whatever failed.

Where a manifest speaks of starters, the scratch trees codecast makes with a
plain `git worktree add` run no checkout hook, since one could link the private
file in. Any other repository's hooks run there as they always have.

### `share` — gitignored directories the worktree borrows

Each entry is symlinked from the main checkout into the same relative path in
the worktree, so one install serves every worktree instead of each paying for
its own. Detection offers `node_modules`, `.venv`, `venv` and `vendor` when they
qualify and no `install`, `generate` or `migrate` command may fill them.

A setup command that installs into a shared directory writes through the link,
into the main checkout's packages. So detection offers a directory only beside
commands known to leave it alone: `true`, `cargo fetch` and `go mod download`.
Any other command withholds them all, `bun install`, `uv sync` and `pip install`
included, since an install also runs the project's own scripts. Listing a directory in `share` links
it regardless: do that only when setup leaves it alone, or when you want setup
to write into the main checkout.

An entry is only shared when it:

- exists in the main checkout as a directory,
- is gitignored there — a tracked directory is already materialized by the
  checkout, and a symlink at an unignored path reads as a worktree diff,
- names a path inside the repo — an absolute path or a `..` hop is refused,
- holds no symlinks pointing back into the repo outside the shared directory
  itself.

That last rule is why a monorepo's `node_modules` is usually **not** shared. A
package manager links workspace packages relatively
(`node_modules/@scope/web -> ../../packages/web`), and those links resolve from
the real directory: inside a worktree they reach the MAIN checkout's source with
no error, so a test run there mixes two trees at once. Codecast's own repo has
that shape, so detection offers nothing there and each worktree installs its own
dependencies.

Only dependency installs belong here, never build outputs. Two worktrees hold
different code, so a shared `target/` or `dist/` would have them overwrite each
other's artifacts.

An entry the worktree already has as a real directory is left alone.

Destroying a workspace removes these links first. A directory-only ignore rule
(`node_modules/`) matches the main checkout's real directory but never the
worktree's symlink, so git reports the link as untracked and refuses to remove
the worktree without `--force`.

### These commands run without asking

`install`, `generate`, `migrate` and `[teardown] run` are shell commands from a
file in the repo, and the scripts in `.codecast/hooks/` are the same thing in
script form. Every acquire, heal and warm-pool build runs them as the person
who owns the machine, with no prompt, whether a person or an agent started it.
Destroy runs `[teardown] run` the same way.

That includes changes nobody here wrote. A pull, a teammate's push or a newly
cloned repo can change a hook or a command list, and the next workspace runs
the new version unread. Treat these files like any other code you run: review
changes to `.codecast/` the way you review a change to a build script.

## `[ports.<name>]`

A named port per workspace, exported as `PORT_<NAME>`. The actual port is
`base + resourceIndex * range`; keep `range` at 100 or more so neighbouring
workspaces never collide.

```toml
[ports.web]
base = 3000
range = 100
```

Allocation starts with ten indices and can extend by ten up to three times.
Acquire reports the extension and names reservation holders if every candidate
is taken. Missing worktrees and deleted branches stop reserving ports, except
while an operation owns them; the main checkout always keeps its reservation.

Use `cast ws acquire <name> --no-ports` for a worker that needs no dev-server
ports. This skips the warm pool, stores the choice, and allocates no named
ports on later acquire or heal calls. `cast ws status <name>` shows the choice.

## `[services.<name>]`

A server the workspace runs, started on demand by `cast dev` in whatever
checkout it is typed in (a worktree, the main checkout, a cloud host). `mode =
"shared"` points every workspace at one instance and requires `url`; `mode =
"isolated"` runs one per checkout and requires `start`.

`start` runs with `bash -c` from the checkout root, detached, with its output in
a log (`cast dev logs`). `port` names the port it listens on (`"web"` or
`"$PORT_WEB"`): inside a workspace that is the port `[ports.<name>]` allocated;
elsewhere `cast dev` takes the first free port from that entry's `base` (else
3000). Both `PORT_<NAME>` and `PORT` hold it. `ready_check` (`http:<port>/path`
or `tcp:<port>`, `$VARS` expanded) decides when it is up; the default is any HTTP
answer at `/`. `stop` is optional: `cast dev stop` ends the process group either
way. The daemon also ends it when the checkout is gone, its runner crashed, or
no client (an open tab counts) has connected for 2 hours awake; `cast dev status`
says why, and `cast dev` starts it again.

When no `[services.web]` is declared, detection supplies one for a web framework
app (Vite, Next, Astro, Remix, SvelteKit, Nuxt, Angular, Vue CLI) at the root or
under `packages/` or `apps/` whose `package.json` has a `dev` script:
`cd packages/web && bun run dev --port "$PORT_WEB"`.

```toml
[services.web]
mode = "isolated"
start = "cd packages/web && bunx vite --port \"$PORT_WEB\" --strictPort"
port = "web"
ready_timeout_sec = 180

[services.db]
mode = "isolated"
start = "pg_ctl start"
stop = "pg_ctl stop"
port = "$PORT_DB"
ready_check = "tcp:$PORT_DB"
```

## `[env]`

Static environment variables exported into every setup command and hook.

```toml
[env]
NODE_ENV = "development"
```

Codecast exports its own names on top of these, and those always win — a
manifest cannot redefine them. A hook script gets `CODECAST_HOOK`,
`CODECAST_ROOT_PATH` (the main checkout the worktree was cut from),
`CODECAST_WORKTREE_PATH`, `CODECAST_WORKTREE_NAME`, `CODECAST_BRANCH`,
`CODECAST_RESOURCE_INDEX`, `CODECAST_PARENT_BRANCH`, and both
`CODECAST_PORT_<NAME>` and `PORT_<NAME>` for every named port.

## `[teardown]`

Commands run when the workspace is destroyed, before the worktree is removed.

Destroy renames the worktree to a `_trash-<uuid>` sibling and releases its Git
registration and port reservations. The files remain there for at least five
minutes; later workspace operations anywhere in the repository sweep expired
trash, including trash left under a worktree that holds worktrees of its own.
If the rename fails, destroy stops and retains the worktree and reservation for
retry; if a later step fails, the worktree is put back and its reservation kept. Destroying
the main checkout's workspace record only releases its state and ports.

```toml
[teardown]
run = ["docker compose down"]
```

## `[verify]`

The repo's check command. `cast workspace check` runs it in the current
directory (a worktree, usually) and exits with its status; the line's verify
station runs it between implement and review (docs/architecture/the-line.md
L1). Leave the table out and `cast workspace check` passes with a note that
nothing is configured.

```toml
[verify]
command = "bun run typecheck && bun test"
```

## `[browser]`

`allow` is the list of origins `cast browser` may navigate to from this
project; omitting it means no policy, and an empty list refuses every site.

`enabled = true` lets the workspace run a headless Chromium of its own, for a
project's tooling that wants its own CDP port (Playwright, a hook). It is off
by default, and detecting a web app does not turn it on. `cast browser` never
needs it: it drives the machine's one managed Chrome. Nothing starts it at
acquire. `cast ws browser <name>` starts it and prints `CDP_PORT=<port>` (it is
also in the workspace's env while it runs). It stops when the flow station that
started it ends, so a run waiting at a gate, on CI or at Go live holds none,
and on `cast ws browser <name> --stop`, `cast ws browser --stop --all` or
`cast ws destroy`.

```toml
[browser]
enabled = true
headless = true
allow = ["https://app.example.com"]

[browser.cdp_port]
base = 9222
range = 100
```

## Old worktrees on a cloud host

A cloud host's disk sweep releases a worktree nobody uses once main holds everything in it. One that holds anything else stays, unless the host turns archiving on. Both settings live in one file on that host, `~/.codecast/host-trees.json`; it is not part of any repository.

```json
{
  "archive": { "on": true, "idle_days": 3 },
  "hold": { "host": false, "paths": [{ "path": "/srv/material", "reason": "why" }] }
}
```

`hold` is the never-touch list: a worktree, or a folder with everything under it. Codecast removes nothing it covers, a clean worktree and a forced `cast ws destroy` included. A listed worktree that is in the trash all the same, because it was listed too late or a run started on an older codecast put it there, goes back where it stood: the daemon looks every minute, and tries again while another delete runs on that disk. Trash says in its name which folder it was; a tree an older codecast trashed is known by the folder the daemon noted while it stood, or by the name git gave it. Trash that nothing places may be any listed path's tree, unless each of those has stood unbroken since before it was trashed. It is renamed to `_trash-kept-<uuid>` and named in the daemon's log, and no sweep deletes it, whatever stands at the path later. Delete or move it yourself, or let the sweeps have it with `cast ws unhold <its path>`. A sweep by a process still on an older codecast asks no list, and deletes trash once it is five minutes old. `"host": "why"` covers the machine. With no file nothing is held and archiving is off. A file that cannot be read, or has a key it should not, holds everything.

With archiving on, a worktree with no live session, process or run, unused for `idle_days`, is recorded and then removed. The record is a commit under `refs/codecast/kept/` in the repository (its HEAD, what was staged, the working files, and commits only its reflog named). Files git ignores, and files that look like credentials, never go into git: they are copied to `~/.codecast/kept-trees/`, readable by the owner alone; a worktree where such a file is already staged or committed stays. Installs and caches are left out. The record is compared with the worktree file by file before the removal and once more after it is moved to the trash. `[teardown]` commands run after the first comparison; a file they remove is in the record, and one they write (other than codecast's own setup log), or a git command that moves the worktree, counts as a change and keeps it. When a removal fails, what is missing is put back from the record, and the record is dropped only once every file in it stands again. Whatever cannot be recorded or compared keeps the worktree, and the daemon's log says why.

```bash
cast ws archive                      # what this host would archive, and which files go outside git; changes nothing
cast ws archive --on --idle-days 3   # let the disk sweep do it here (--off stops it)
cast ws archived                     # this repository's records
cast ws unarchive fix-auth           # bring one back, with its branch and staged changes
cast ws hold /srv/material --reason "why"
cast ws unhold /srv/material
```

A record stays until someone deletes it, and a restored worktree needs its install again (`cast ws acquire <name>`).

## `[host]`

Machine-level setup for a cloud host: what the repo needs installed and running there beyond the tools codecast installs itself. Every wake and placement applies it once per change (the host stamps a hash of it in `~/.codecast/host-setup.json`), before any worktree is acquired, so a new host and a changed spec both converge. A person's own needs go in the same table in `~/.codecast/host.toml` and merge with the repo's.

```toml
[host]
packages = ["postgresql", "redis-server"]    # apt packages
services = ["redis-server", "postgresql"]    # systemd units, enabled and started
run = ["sudo -u postgres createuser -s ubuntu || true"]   # from the checkout, in order; each must be safe to run again
```

A failed step is reported with its output and retried on the next wake; it never stops a session. `cast hosts setup [id] [--force]` applies it by hand.

## `[sync]`

What travels between the laptop and a cloud host when a session starts there and while its folder is kept in step (`cloud/syncSide.ts`). By default the whole working folder travels, gitignored files included, since both machines are the person's own. A cloud start leaves untracked files named like a credential (`.env*`, keys, `credentials*.json`) unless `[setup] copy` or an `always` pattern names the file; without a copy list `.env` and `.env.local` still go, except when the start moved to another machine than the one asked for. Keeping a folder in step leaves every file with such a name on its own machine, tracked ones too, unless an `always` pattern names it: each side keeps its copy, a commit that changes one reaches a copy nobody edited, and a new laptop copy gets the files `[setup] copy` lists (with no list, the usual `.env` files) from the checkout beside it. The daemon's log names each file left out. A short list of credential files never travels (below). What stays on its own machine, each for a reason `cast sync status` names: dependency and build folders the host rebuilds (`node_modules`, `.venv`, `target`, `dist`, `dist-*`, `.next`, …), untracked audio and video (renders, recordings), untracked compiled programs (they run only where they were built), an untracked file over 100 MB, the largest untracked files while the lot is over 1 GB, files a running process owns (sockets, database journals), nested repositories, and per-machine folders (codecast's worktrees and logs, other agent tools' worktrees, a local Convex backend). Any other tracked file always travels. This table adjusts that for the repo:

```toml
[sync]
always = ["fixtures/big.bin", "node_modules/@local"]   # travel even where a default would leave them
never = ["data/local.db", "*.sqlite"]                  # stay on their own machine
```

A pattern with no `/` matches a name at any depth; `**` crosses folders. A person's own patterns go in `cast config sync_always` and `cast config sync_never` (comma-separated) and add to the repo's. Anything else that stayed behind can still be fetched on request: `cast sync pull <path>`.

A built-in list of credential files, `packages/convex/.env.local` and `outreach/backend/.env`, stays on its own machine. `cast config move_leave_behind "path/one,path/two"` adds files or folders by exact path, relative to the repository. The list holds for a cloud start, a synced folder, `cast cloud`, `cast sync pull` and `cast sync diff`, and for moving a session to another machine (`cast migrate`, `cast remote push`), which otherwise copies the `[setup] copy` files with the checkout. No `always` pattern lifts it, and none makes a bare repository travel, since its objects can hold such a file; files git tracks inside one still do. What stayed is printed, or listed in `cast sync status`. Nothing is copied when codecast cannot keep such a file here: git tracks it, an unpushed commit holds it, it is reached through a symlink, or the config cannot be read. When git neither tracks nor ignores such a file, a move, a cloud start and `cast cloud` refuse too, while a folder sync leaves the file behind and carries the rest. `cast sync pull` brings a repository inside a folder without its `.git`, and refuses a bare repository or a path inside a `.git`, since git's store can hold such a file after every commit has dropped it; `cast sync pull --ref` brings a branch or commit.

## `backend`

Which substrate the workspace runs on: `local` (a git worktree here), `e2b` or
`mac`. See [workspace-backends.md](./workspace-backends.md).

```toml
backend = "local"
```
