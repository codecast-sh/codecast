# Getting Started with Codecast Development

## What You're Setting Up

A CLI daemon watches the history files coding agents write (Claude Code, Codex, Cursor, Gemini, OpenCode, pi, Grok, Muse Spark) and syncs them to a Convex backend. The web, desktop and mobile apps read from Convex live, and messages sent from them travel back through the daemon into the agent's terminal.

![Local development: dev.sh runs Vite and the gated Convex pusher, cast start runs the daemon, and both talk to the Convex deployment named in packages/convex/.env.local](diagrams/dev-setup.svg)

| Package | What it does |
|---------|-------------|
| `packages/cli` | `cast` CLI and daemon: watches sessions, syncs to Convex, injects messages |
| `packages/convex` | Backend: schema, queries, mutations, auth, HTTP routes |
| `packages/web` | React + Vite web app |
| `packages/shared` | Contracts and utilities shared by every package (agent registry, render, diff) |
| `packages/electron` | Desktop app (Electron wrapper around the web app) |
| `packages/mobile` | iOS app (Expo / React Native) |
| `packages/browser-extension` | Chrome extension behind `cast browser` |
| `packages/vscode-extension` | VS Code / Cursor extension for `cast blame` |
| `packages/evals` | Prompt evals against frozen moments (`./evals`) |

---

## 1. Prerequisites

```bash
# Bun (package manager + runtime)
curl -fsSL https://bun.sh/install | bash

# Node.js 20+ (required by Convex CLI)
brew install node
```

## 2. Clone and Install

```bash
git clone git@github.com:codecast-sh/codecast.git
cd codecast
bun install
```

## 3. Create Environment Files

Run these commands from the repo root. Each package also has a `.env.example` listing every variable it reads. No repo-root `.env.local` is needed; if a Convex CLI run leaves one with `CONVEX_DEPLOYMENT=anonymous`, `dev.sh` and `deploy.sh` both work around it.

### `packages/convex/.env.local`

```bash
cat > packages/convex/.env.local << 'EOF'
CONVEX_SELF_HOSTED_URL=https://convex.codecast.sh
CONVEX_URL=https://convex.codecast.sh
CONVEX_SITE_URL=https://convex.codecast.sh
EOF
```

> **Deploys read the admin key from the vault.** `packages/convex/deploy.sh`, which `cast flow run` runs when your change touches the backend (step 9), takes the production admin key from the Codecast team vault (`convex-admin-key`) when the shell does not carry it, so landing a backend change takes being signed in to `cast` as someone who can use that secret. That is everyone in the team while the secret is open to it, and only the people its Access names once it is restricted; anyone else can still land web and CLI changes, and asks for access on the secret in the Vault. Only the gated dev pusher in `./dev.sh` (step 5) reads `CONVEX_SELF_HOSTED_ADMIN_KEY` from this file, and with it there every Convex change you save goes straight to production. Leave it out until you mean that; without it the web app still runs against production data and the pusher just can't push. To experiment without touching prod, point these values at your own deployment (see [Self-Hosting](SELF-HOSTING.md)) and set `CONVEX_FRESHNESS_REMOTE` to the remote that deployment ships from.
>
> The pusher and `deploy.sh` refuse a tree behind the `codecast-sh/codecast` remote's `main`, whatever that remote is called; with no such remote they fall back to `origin`. If you cloned a fork, add it so they check the real source of truth: `git remote add upstream git@github.com:codecast-sh/codecast.git`. A fork's own `main` can sit hundreds of commits behind, and a push from that tree deletes every newer function from production.

### `packages/web/.env.local`

```bash
cat > packages/web/.env.local << 'EOF'
VITE_CONVEX_URL=https://convex.codecast.sh
VITE_SENTRY_DSN=
VITE_POSTHOG_KEY=
VITE_POSTHOG_HOST=https://us.i.posthog.com
PORT=3000
EOF
```

Sentry and PostHog stay off with these blank, which is what you want locally.

### `packages/cli/.env.local`

```bash
cat > packages/cli/.env.local << 'EOF'
CONVEX_URL=https://convex.codecast.sh
CODE_CHAT_SYNC_WEB_URL=https://codecast.sh
EOF
```

### Optional: `packages/mobile/.env.local`

Only if working on the iOS app:

```bash
cat > packages/mobile/.env.local << 'EOF'
EXPO_PUBLIC_CONVEX_URL=https://convex.codecast.sh
EXPO_PUBLIC_POSTHOG_KEY=
EXPO_PUBLIC_POSTHOG_HOST=https://us.i.posthog.com
EOF
```

### Optional: desktop app against your local web

The desktop app reads no `.env` file. Pass the origin on the command line; `bun run dev` in `packages/electron` already does (`CODECAST_URL=https://local.codecast.sh electron .`). The desktop app's origin must be https, and the proxy from step 4 serves http only until you add TLS: follow the comment in `nginx.dev.conf.example` (a mkcert certificate and a 443 server block). Use one scheme consistently, because http and https are different localStorage origins.

A from-source run (`electron .`) also opens a Chrome DevTools Protocol port on `127.0.0.1:9333` so `cast app` and the perf harness can drive it. Set `CODECAST_CDP_PORT` to move it, or to open one on a packaged build.

## 4. Set Up Local Domains

```bash
sudo ./setup-hosts.sh
```

Install nginx first (`brew install nginx`); the script does not. It adds `local.codecast.sh` (and `local.1.codecast.sh` to `local.3.codecast.sh`) to `/etc/hosts`, copies `nginx.dev.conf.example` to `nginx.dev.conf` if you have none, and installs a launchd service that runs nginx with it. Skip this if you're fine using `http://localhost:3200`.

## 5. Start Everything

```bash
./dev.sh
```

This starts Vite on port 3200 and the Convex pusher (`packages/convex/scripts/gated-push.ts`), with a watchdog that restarts either if it crashes. The pusher waits for 3 seconds of quiet in `packages/convex/convex/`, runs the whole-program typecheck, then pushes once. It refuses to start while the tree is behind `codecast-sh/codecast`'s main (step 3), because a push from a stale tree deletes newer functions from the deployment; `dev.sh` prints the pull instruction and starts the pusher once you pull. Open **http://local.codecast.sh** (https once you have added the TLS block from `nginx.dev.conf.example`) or `http://localhost:3200`.

`Ctrl+C` to stop. Run `./dev.sh` again to restart; it cleans up its own leftovers.

### Multi-instance

```bash
./dev.sh 0    # port 3200 → local.codecast.sh
./dev.sh 1    # port 3201 → local.1.codecast.sh
./dev.sh 2    # port 3202 → local.2.codecast.sh
```

### Running packages separately

```bash
cd packages/web && bun run dev       # Vite dev server (HMR) on vite's default port
cd packages/cli && bun run dev       # the cast CLI from source (pass a command, e.g. `bun run dev status`)
```

Leave the Convex pusher to `dev.sh`, which checks the tree is fresh before starting it. To ship Convex changes without `dev.sh`, run `packages/convex/deploy.sh`; never a raw `npx convex deploy` or `convex dev`.

## 6. Convex Application Env Vars

The `.env.local` file from step 3 handles deployment credentials. The application env vars below are already set on the production Convex deployment. You only need to run these when setting up a new instance; [Self-Hosting](SELF-HOSTING.md) lists every variable. Each value is in the Codecast team vault under the same name (`cast vault ls` lists them):

```bash
cd packages/convex
npx convex env set SITE_URL "https://codecast.sh"
npx convex env set RESEND_API_KEY "<from the vault>"
npx convex env set ANTHROPIC_API_KEY "<from the vault>"
npx convex env set AUTH_GITHUB_ID "<from the vault>"
npx convex env set AUTH_GITHUB_SECRET "<from the vault>"
npx convex env set AUTH_APPLE_ID "sh.codecast.web"
npx convex env set AUTH_APPLE_SECRET "<from the vault>"
npx convex env set GITHUB_APP_ID "<from the vault>"
npx convex env set GITHUB_APP_PRIVATE_KEY "<from the vault>"
npx convex env set GITHUB_APP_WEBHOOK_SECRET "<from the vault>"
npx convex env set GITHUB_APP_SLUG "codecast-sh"
npx convex env set GITHUB_APP_CLIENT_ID "<from the vault>"
npx convex env set GITHUB_APP_CLIENT_SECRET "<from the vault>"
npx convex env set GITHUB_WEBHOOK_SECRET "<from the vault>"
```

The Convex dashboard for the self-hosted instance runs on the Convex production host on port 6791: tunnel to it with `ssh -N -L 6791:127.0.0.1:6791 <host>`, then open `http://localhost:6791`. That host takes SSH only from allowlisted IP addresses with the key in the vault's `convex-prod-ssh-key`, so ask Ashot for the host name and to allow your IP.

(`npx convex dashboard` does not work with self-hosted Convex.)

## 7. CLI Setup

The quickest route is the released binary (`curl -fsSL codecast.sh/install | sh`), then `cast auth`.

### Running the daemon from your checkout

To work on the daemon, run it from source: `bun run packages/cli/src/main.ts setup`, then `bun run packages/cli/src/main.ts restart --wait`. It does not reload on save, so run `restart --wait` again after each edit. The README's "Run the daemon from source" section has the details and how to switch back to the released binary (`cast setup`, then `cast restart --wait`). A source daemon never updates itself, and a forced update (below) does not touch it; pull and restart to pick up other people's changes.

### Building a binary

To build a binary yourself:

```bash
cd packages/cli
bun run build:binary               # produces ./codecast
cp codecast ~/.local/bin/codecast
ln -sf ~/.local/bin/codecast ~/.local/bin/cast

cast config convex_url https://convex.codecast.sh   # only for a backend other than codecast.sh's
cast config web_url https://codecast.sh
cast auth                           # authenticate via browser
cast start                          # start the daemon
cast setup                          # start it on login (launchd, systemd, or Task Scheduler under WSL)
```

The CLI config lives at `~/.codecast/config.json`:

```json
{
  "web_url": "https://codecast.sh",
  "convex_url": "https://convex.codecast.sh",
  "auth_token": "set-by-cast-auth"
}
```

## 8. Testing

### Unit and integration tests

Every package runs `bun test`. Run the test file you changed (`bun test <file>`) rather than a whole suite; whole-suite runs are the load a busy machine cannot absorb. CI (`.github/workflows/ci.yml`) runs typecheck, lint and the convex, web, cli, shared, platform, mobile and electron suites, plus the cli messaging e2e against a real tmux. Its checks run twice for each change: on your machine as Local CI before it lands (step 9), and on Codecast's own CI machines once it is on `main`. `cast ci show <sha>` reads a commit's verdict, and every deploy waits for a green one.

### End-to-end proof

`cast doctor` proves the sync loop live: transcript to server, server to daemon to tmux inject, echo back. Exit code 0 means the whole loop works.

### Driving the app itself: `cast app`

`cast app` drives the running web or desktop app the way a user does, on top of `cast browser`. `cast browser` knows pages; `cast app` knows codecast: which surface is which, what "signed in" and "settled" mean, which build is loaded, and how to become a known account for a run. Every verb attaches to the page over the Chrome DevTools Protocol and reads the app's own handles (`window.__CODECAST_BUILD`, `__syncActivity`, `__syncReplication`, `__navLog`, and `__inboxStore`), so nothing scrapes the DOM for state.

```bash
cast app doctor                     # origin, build, account, daemon owner, sync role, settled; exit 1 if not drivable
cast app surfaces                   # the surfaces goto accepts and sweep walks
cast app goto tasks                 # a surface by name; confirms where the app landed
cast app goto jx7abcd               # a conversation by short id
cast app wait-settle                # catch-up quiet, outbox empty
cast app sweep --json               # every surface: rendered, no crash, no errors, no redirect
cast app as-user demo@example.com   # sign the page in as a named account (--restore puts yours back)
cast app shot                       # screenshot into the conversation
cast app --desktop doctor           # the same against the desktop app
```

The loop is doctor, goto, wait-settle, then prove with `cast browser` (snapshot, get text, shot) or `eval`.

The target is this session's tab, in whichever browser `cast browser` would use: your own Chrome through the extension by default, even before pairing. A missing or disconnected extension reports a recovery step; it never starts the separate agent Chrome. Ordinary commands do not accept `--clone`, and old session selections cannot change the default. Separate Chrome is available only through the advanced browser command, for work the human explicitly authorizes. The origin is local dev when vite answers on port 3200 and production otherwise (`--origin <url>` or `CAST_APP_ORIGIN` overrides). `--desktop` drives the desktop app over its debugging port instead: a from-source run opens `127.0.0.1:9333`, a packaged build only with `CODECAST_CDP_PORT` set. Any Electron app can own that port (the mail app takes 9333 when it starts first), so doctor refuses a port whose pages are not codecast; run codecast with `CODECAST_CDP_PORT=<free port>` and pass the same variable to `cast app`.

Install [Codecast for Chrome](https://chromewebstore.google.com/detail/codecast/odfpgkdaibmjhhnbndgbjlhdbciciifd), then run `cast browser extension setup` in a terminal on that same computer and click **Pair** in Chrome. `cast browser extension status` confirms the connection. Chrome keeps the store extension up to date. See the [browser guide](https://codecast.sh/documentation/browser) for other Chrome profiles and migrating from an unpacked copy.

`cast browser status` and `tabs` inspect without creating tabs. Page actions require an existing page; `open <url>` creates that URL directly in a background tab, with no blank setup tab.

`goto` and `sweep` navigate in-app (pushState, the way a click routes) so surfaces switch in milliseconds and the store stays warm. The tab shell re-asserts its own URL when the destination is outside it (the settings pages, for one), so a bounced navigation falls back to a full document load; `--reload` forces that for every step. On local dev a full load is a vite transform pass and can take 30 seconds or more.

`as-user` mints a real token pair through `packages/convex/run.sh verification:mintSession` (admin key, so only from the codecast checkout), parks every app window on a blank page, swaps the pair into localStorage and reloads. Parking matters: any live document on the origin holds an auth client that rotates a fresh refresh token the moment it sees it, and the reloaded page then boots signed out. The identity that was there is saved on the page; `as-user --restore` puts it back and ends the session it made, which lasts 2 hours at most. It never changes the signed-in account in your own Chrome; use `--desktop` for an authorized account change in the desktop app. The user must own this machine's daemon for daemon-backed surfaces (terminal, vault, device commands) to read as online; doctor says when they do not.

A dev server signs itself in. Every `cast dev` port is a fresh origin with nothing in its localStorage, so `cast browser open` on a dev URL that boots signed out has the page POST to `/__cast/dev-session` on its own server (`packages/web/plugins/devSignIn.ts`, serve only, never in a production build). The request carries a secret the server makes anew each run and leaves in `~/.codecast/dev-session/<port>.json`, readable by your user alone. That mints a session for the user this machine's `cast` is signed in as, through the same `run.sh verification:mintSession`, from this checkout or the main checkout behind a worktree. The app stores it (`lib/devSignIn.ts`) and the page reloads signed in. The session is marked with the machine and port, lasts at most 12 hours, and is ended when the server stops. A page left open across a restart gets a new session at the next `cast browser open`, which never replaces a sign-in the page got any other way. Only a same-origin page on this machine that carries the secret gets an answer, so a dev URL opened by hand stays signed out until `cast browser open` has opened that origin once in the same browser. A machine without the admin key, or a dev server pointed at another deployment, stays signed out and logs why in the console. Sign-in pages (`/login`, `/signup`, …) never sign themselves in, so the signed-out flows stay testable. The root is the marketing page either way, so open `/inbox`.

To look at a screen without anyone's account, run `cast dev --fixture`. It serves the web app over an invented workspace (`packages/web/lib/acmeWorld`), with no backend and no sign-in address, and refuses to start when it could reach a real backend or finds a signed-in `cast` (`packages/web/plugins/fixtureMode.ts`).

The surface list lives in `@codecast/shared/contracts/appSurfaces.ts`. A test in `routes.manifest.test.ts` fails when a param-free signed-in route is missing from it, or when it names a route the router no longer serves.

### Convex test scripts

Some test scripts hit the Convex API directly. Get a token from `cast auth` or the Convex dashboard:

```bash
CONVEX_API_TOKEN=your-token bun packages/convex/test-pending-messages.ts
```

### Typecheck

```bash
cast check                          # the programs in .codecast/check.toml this tree's changes reach
cast check --all                    # every program listed there
cast check web                      # one program
```

`cast check` runs `bun check` with the bun that `.codecast/check.toml` pins, which it downloads once per machine and keeps apart from your own. The first check of a tree takes a minute or two; later ones take seconds. Don't run `tsc --noEmit` yourself: each fresh run rebuilds the whole program, and many at once push the machine into swap.

## 9. Landing a Change

Changes go straight to `main`; the team does not open pull requests. When your change is done and verified, run this from the agent session that made it:

```bash
cast flow run
```

It commits only the files and lines that session wrote (other sessions' edits in the same checkout stay where they are) and takes the commit through the change flow, `.codecast/flows/change.cast` (`cast flow show change` prints it):

| Station | What it does |
|---------|-------------|
| CI | Runs all of CI on that change merged onto `main`, on codecast's own CI hosts, while the review reads it |
| Review | An independent agent reads the diff and approves, asks for changes or rejects |
| Land | Rebases onto the newest `main`, runs the before-push steps the change touches (`.codecast/workspace.toml` `[[ship.deploy]]`), then pushes to `main` |
| Deploy | Waits until every deploy target the change touches is live |

A failure at CI, changes asked for at Review, a conflict at Land, or red CI on `main` after landing comes back to the session as its next turn. Fix it and end the turn; the run goes on by itself, and no person is asked. `cast flow run --dry-run` shows what would run without starting anything. Outside an agent session, `cast flow run --checkout` takes everything uncommitted in the checkout instead, a commit per session that wrote it.

Land's before-push steps are the composer typing guard (`packages/web/scripts/typing-guard.sh`, for `packages/web`, `packages/shared` and `platform`) and the Convex deploy (`packages/convex/deploy.sh`, for `packages/convex`, `packages/shared` and `platform`). Convex goes out before the push because web rebuilds the moment `main` moves, and a client calling a function prod lacks breaks the page that asked for it. A commit pushed by hand gets no such step, so if you ever push one that adds a Convex function, run `packages/convex/deploy.sh` from a tree holding it first.

After a land, every target goes out on its own (`.codecast/deploy.toml`):

| Target | How it goes live |
|--------|------------------|
| backend (Convex) | Deployed by Land, before the push |
| web | Railway rebuilds on every push to `main` |
| cli | A release is cut once CI on `main` is green, when the change touches `packages/cli`, `packages/shared` or `platform` (see "CLI Binary Distribution" below) |
| mobile | An OTA update once CI is green, when the change touches mobile, shared, web or platform code |
| desktop | A signed release once CI is green, when the change touches `packages/electron` |

Nobody presses deploy. When CI on `main` goes red under your change, fix it forward straight away, since every later deploy waits on green.

---

## Runtime Flags

`cast status` shows the daemon's WebSocket state separately from a live backend check:
network interfaces, DNS resolution time, an authenticated API request, and its round-trip
latency (including server processing). Requests taking at least one second are marked slow.
DNS and API checks run concurrently with a three-second deadline and no retries. Failed
checks distinguish authentication rejection, server errors, timeouts, and connection failures.
Saved daemon state older than two minutes is shown as unknown.

Use `cast status --no-network` for local diagnostics without live probes, or
`cast status --json` for machine-readable output. Neither mode prints the saved auth token.
`cast doctor` runs the fuller sync self-test.

These aren't in `.env` files; set them in your shell when needed:

```bash
# Debugging
DEBUG=1 cast start                  # verbose daemon logs
DEBUG_CLI=1 cast status             # verbose CLI command output
ASK_DEBUG=1 cast ask "query"        # debug AI search

# Pause sync
CODECAST_PAUSED=1 cast start        # start daemon but don't sync
# CODE_CHAT_SYNC_PAUSED=1           # legacy name, same effect

# Override working directory
CODECAST_CWD=/path/to/project cast start

# Bind session to task/plan
CODECAST_TASK_ID=ct-xxx cast start
CODECAST_PLAN_ID=pl-xxx cast start

# Disable colored output
NO_COLOR=1 cast status
```

For parallel work in isolated worktrees, `cast ws acquire <name>` is the better tool: it copies env files and allocates ports from `.codecast/workspace.toml`.

A project can keep settings out of every copy by naming them in `.codecast/leave-out`, one name a line, checked into git. New and warm worktrees, cloud starts, moves, landing checkouts and the laptop copy of a synced session then leave those settings out; the copied file says which, and whoever needs one asks with `cast vault request`. While a project has a list, a sync and `cast run` leave its setup files on each machine, since they carry a file whole, and `cast sync pull` refuses one by name. A setting is taken out where it stands on a line of its own, in a list (`- NAME=value`), beside others on an `export` line, or as a JSON key. A file where a listed name stands anywhere else, whose value has no sure end, or that is not plain UTF-8 text, is not copied at all, and the output names the file and the line. A comment that mentions a listed name is taken out whole. Only a setting that takes the name over, such as `OTHER=$NAME` or `OTHER="Bearer ${NAME}"`, stays as it is. Snapshots that may be pushed leave untracked setup files out too. `cast ws acquire` and `cast ws heal` print how many entries were left out.

The list cannot know a value that nothing in the file ties to the name, so look for old values in comments before you rely on it. These stay in the copy: an old value in a comment above the one that names the setting, or in a comment of several words below it; a second line of a value that itself reads `name=x`; and what another setting writes beside the reference, as in `OTHER="$NAME value"`.

A cast from before this file ignores it without a word and copies everything, so a machine is protected once its `cast --version` is checked, never because the file is there. Start the file with the version it takes effect from:

```
# Takes effect from cast <version>. An older cast ignores this file and copies every setting.
PAYMENT_KEY
```

These are set automatically by coding agents (don't set manually):

```bash
CLAUDE_CODE_SESSION_ID=...          # set by Claude Code
CODEX_SESSION_ID=...                # set by Codex CLI
CODECAST_RESTART=1                  # set when daemon auto-restarts
```

The daemon also reads these OS-level vars (you don't set them):

```bash
HOME                                # ~/.codecast, ~/.claude, etc.
PATH                                # enriched with /opt/homebrew/bin for spawned processes
APPDATA                             # Windows: Cursor config path
XPC_SERVICE_NAME                    # macOS: detects if running as launchd service
TMUX / TMUX_PANE                    # tmux session/pane detection
```

---

## CLI Binary Distribution

Releases go out by themselves: when a commit that touches the CLI lands on `main`, the server sends the `cli` target, which runs `scripts/cut-cli-release.sh --runner codecast` while that commit's CI still runs, and publishes only once CI is green. That cuts on Codecast's own machines with no GitHub Actions in it: the darwin build and signing run on Ashot's Main Mac, whose login keychain holds the Developer ID certificate (`Developer ID Application: Ashot Petrosian (WRG9THCK9Q)`), and finalize runs on the codecast Linux host, which builds the linux and windows binaries and publishes with the vault's R2 and `latest.json` signing keys. A release is live once `https://dl.codecast.sh/latest.json` names its commit.

### Cut a release from CI (no local certificate)

The server cuts the release on GitHub by itself when the Main Mac is offline or out of room, has not picked the send up in 4 minutes, or took it and went offline for 10 minutes before its run began. Dispatch one by hand only when those waits have passed and the deploy still shows no GitHub run; a second cut races the server's for the same version tag. The certificate and its passphrase also live in two repo secrets, `MACOS_SIGN_CERT_P12` and `MACOS_SIGN_CERT_PASSPHRASE`, so this needs only repo access:

```bash
gh workflow run cut-cli-release.yml -R codecast-sh/codecast
```

The workflow builds and signs the two darwin binaries on a macOS runner,
uploads them to R2's staging prefix, and dispatches "Finalize pre-uploaded CLI
release". Finalize builds the linux and windows binaries itself, waits for a
green CI verdict on the commit, checks the darwin pair against the cut's
manifest, tags the source commit, creates the GitHub release and
publishes the immutable R2 objects and `latest.json` (only over an older
release whose commit the source holds). Its version is one past the highest v* tag and `latest.json`. Pass
`-f dry_run=true` to build and sign without publishing anything.

### Forcing a release out

A new release reaches machines as their daemons update on their own schedule. To make every machine in a team move to it now, raise the team's minimum version:

```bash
cast force-update <version> --team <team>              # team admins only
cast force-update <version> --deploy dp-N               # the release's deploy: raises its team's floor only when the daemon changed, waits, records who took it
```

Force only a release you have checked: run it yourself first (`cast update`, then `cast status` and `cast doctor`), and give it time live. The team's rule is a release live for 8 hours with no rollback. A forced bad release restarts every machine onto it at once. Without `--team` or `--deploy` the command moves every machine's floor and is for platform staff only. A team admin undoes a floor with `--team <team> --lower-to <version>` or `--clear`.

### npm and Homebrew mirrors

Neither path publishes the npm package or the Homebrew tap. Those are non-fatal mirrors that `packages/cli/scripts/deploy.sh` publishes from a laptop. It reads R2 credentials from `packages/cli/.env.deploy`, whose two keys are the vault's `cli-release-r2-access-key-id` and `cli-release-r2-secret-access-key`:

```bash
AWS_ACCESS_KEY_ID=<s3-access-key>
AWS_SECRET_ACCESS_KEY=<s3-secret-key>
R2_ENDPOINT=https://<account>.r2.cloudflarestorage.com
```

Then `cd packages/cli && ./scripts/deploy.sh`.

To rotate the certificate: export a fresh `.p12` from Keychain Access on Ashot's machine (the escrow copy), replace both repo secrets, and import it into the Main Mac's login keychain.

---

## Convex Auto-Set Vars

These appear in code but are set by the Convex runtime or Railway infrastructure, not by you:

```bash
CONVEX_SITE_URL        # auth.config.ts: auth provider domain, set by Convex
CONVEX_CLOUD_ORIGIN    # Railway env var on convex-backend service
CONVEX_CLOUD_URL       # alias for CONVEX_CLOUD_ORIGIN
```

---

## Scripts

| Script | What it does |
|--------|-------------|
| `./dev.sh` | Start Vite and the gated Convex pusher, with a watchdog |
| `./dev.sh N` | Multi-instance (port 3200+N) |
| `sudo ./setup-hosts.sh` | Add local domains to `/etc/hosts` and run nginx (already installed) as a launchd service |
| `packages/convex/deploy.sh` | The only way to deploy Convex: refuses a tree behind `codecast-sh/codecast`'s main |
| `scripts/vendor-platform.sh` | Refresh the `platform/packages/` mirror of `~/src/platform` (`--check` reports drift) |

## Troubleshooting

**`dev.sh` says hostname not in `/etc/hosts`.** Run `sudo ./setup-hosts.sh`.

**Convex functions not updating.** Check the `dev.sh` log. The pusher refuses a tree behind `codecast-sh/codecast`'s main (the log names the remote; pull with `git pull --rebase <remote> main`) and skips a push while the typecheck fails, so a save that lands during a failing pass can be skipped. `packages/convex/deploy.sh` pushes explicitly.

**Port already in use.** `dev.sh` cleans up after itself, so run it again. Or: `lsof -ti :3200 | xargs kill`.

**CLI can't connect.** Check `~/.codecast/config.json`, try `curl https://convex.codecast.sh`, re-auth with `cast auth`.

**Auth callback fails.** `SITE_URL` on the Convex deployment must match your web app URL exactly (with protocol, no trailing slash).

**`npx convex dashboard` doesn't work.** Self-hosted Convex doesn't support it. Tunnel to the dashboard on the Convex host instead (step 6).
