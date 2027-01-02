# Codecast

**Detail lives next to the code.** Before you read or change code in a package, read its `AGENTS.md`: `packages/web`, `packages/web/store`, `packages/cli`, `packages/convex`, `packages/mobile`. Claude loads one when it reads a file there. Codex loads only the files between the repo root and the folder it started in, so open the others yourself. It also cuts them off at 32 KiB in all, so in `packages/web/store` or `packages/web/app/(marketing)` open that file yourself too. Every rule below applies whether or not you have read them.

## Working directory

Work directly in the main checkout. Other sessions may have uncommitted work in the tree: scan `git status`/`git diff` before editing shared files, and never revert changes you didn't make.

Take a worktree only when parallel edits would collide, and only with `cast ws acquire <name>` (or `cast spawn --subagent --isolated` for a worker), which puts it at `.codecast/worktrees/<name>` on branch `codecast/<name>` with its env files, install and own `PORT_WEB` for `cast dev`. Never a raw `git worktree add` or a path of your own: that tree has no env files or ports and is never reclaimed. Remove it with `cast ws destroy <name>` once its work has landed.

**Run no Convex CLI command in a worktree** (`convex codegen`, `convex dev`). The convex package's `.env.local`, copied into every worktree, holds the prod admin key, so any of them pushes that tree's whole function set to prod and reverts what main has that it lacks. Typecheck against the committed `_generated`, and deploy only through `deploy.sh` from a tree that contains origin/main.

## Shipping

The session that made a change owns it through deploy and production validation. Once it is verified locally, run `cast flow run`. It commits only your own edits, checks and reviews them, lands them on main with no pull request (Convex first when the backend is touched) and waits until every touched target is live. The run goes one way: one review, one fix, CI, Land. What the reviewer or CI finds comes back as your next turn: fix it and end the turn, and the run goes on by itself. The fix is not reviewed again. Don't push main by hand, and don't leave finished work uncommitted for someone else to ship. Unfinished work stays uncommitted.

Main deploys itself; nobody presses deploy. Web rebuilds on every push, the backend goes out at Land, the phone and desktop apps once CI on main is green, and the CLI as its commit lands, released only once its CI passes. When CI on main goes red under your change, fix it forward straight away: later deploys wait on green. Once live, the run wakes you to validate in production (the live surface, `cast events`, logs, metrics, or a trigger when it needs a soak window). Fix forward or roll back on a regression, and pin `cast state --status done` only once validated.

**Changes just go out (Ashot, 2026-12-29).** A finished change starts its run at once with `cast flow run`. Codecast picks the machine, and moves the start to another when one cannot take it: never choose, check, free or wait for a machine. There is no list, no turn, no order between changes, no machine all runs must use and no session that decides when another's change goes: any such arrangement made before this is over, whoever set it, and nobody makes a new one. Never cancel, hold or restart another session's run, and never restart your own to get a fresh review. If your start is refused, the words say what about the change to fix; a machine's trouble is codecast's to repair. The landing line in code is the only queue.

**Live in under 15 minutes (Ashot, 2026-12-29).** That is the target for every change, counted from `cast flow run` to live on every target it touches. When yours takes longer, find the step that took the time and fix its cause for every change, or add what you measured to the work of a session already fixing it. CI, the review and production validation stay whole, and the run is never cancelled, restarted or gone around to save time.

**Whatever reaches main goes out (Ashot, 2026-12-27).** Only these may stop a change: CI and checks in code, the flow's one independent review, a yes that a written rule reserves for a person, and a production pause that a person ordered or a rollback brought. No agent role or session gives a go, a price approval, a slot, an order or a freeze, or pauses production on its own judgment, and none waits for one. An agent may set and lift a pause that belongs to something a person approved. One that sees a danger puts the stop in code or brings the fact to a person. The session whose change broke main or a deploy fixes it; whoever pushed the commit answers for it when that session does not, or when none is named, by a fix forward or a revert. No role takes it over. A rollback needs the pause permission: a session of someone who holds it may roll back its own change's regression, and any other session fixes forward or reverts and brings the need for a rollback to someone who holds it.

**No role is a gate.** The same holds for all work, not only deploys: no role or lead session approves, prices, schedules or orders another session's code, tests, evals or machine use, and none turns a finding into a rule that others wait on. Don't save another session's hold as a memory. Codecast and Union are separate organizations: a session of one gives no rulings or requests to the other's unless a person asked for that exchange.

## Vendored platform packages

`platform/packages/` is a GENERATED mirror of `~/src/platform`. Never edit it by hand: change the canonical copy, run `scripts/vendor-platform.sh`, and commit the mirror with `platform/package.json`, `platform/tsconfig.base.json` and `platform/vendor-manifest.txt`, which CI checks. Every `@platform` dep points inside the checkout (`file:../../platform/packages/<name>`), never at `~/src/platform`, because Railway, the CLI release and the desktop build run from a fresh clone. Never delete `packages/web/node_modules/.vite` under a live dev server that lacks `plugins/depsCacheGuard.ts`. Adopting a package, or a red `test-platform` job: `docs/architecture/vendored-platform.md`.

## Typechecking

Typecheck with `cast check`; never run `tsc --noEmit` yourself (thirty fresh `tsc` runs put this machine into swap and stalled everything on it). This tree's programs are listed in `.codecast/check.toml`: `cli`, `web`, `convex`, `mobile`, `sim`, `evals`, `playground` and `ci-scripts`. `cast check` runs those your changes since origin/main reach, or all when nothing changed; `--all` runs every one, `cast check web` one.

When a check is red with errors nobody wrote ("has no exported member 'X'" for an export that is on disk), the run read the tree while another session was writing it: confirm the code on disk, then run `cast check <project>` again before changing anything. Each ask reads the disk, so `--fresh`, which rechecks every file, is only for a verdict that stays wrong.

## Tests

Run test files directly (`bun test <file>`), from the package's own directory, and keep whole-suite runs rare: they are the other load this machine cannot absorb in parallel. The test guidance for `packages/web`, `packages/cli`, `packages/convex` and `packages/mobile` is in each one's `AGENTS.md`. Every test process gets its own temp folder, removed when it ends, kill -9 included (`scripts/ci/run-temp-folder.ts`); `CODECAST_KEEP_TEST_TMP=1` keeps it for debugging. A new package that runs `bun test` names `run-temp-folder-preload.ts` first in its `bunfig.toml`. A flaky test is fixed or deleted within 14 days of being quarantined; the policy and the list are in `QUARANTINE.md`.

## Git history

Keep history flat: rebase, never merge. Pull with `git pull --rebase`, and bring a branch up to date with `git rebase origin/main`.

## Convex deploys

A Convex deploy pushes a whole-tree snapshot: a tree behind origin/main DELETES newer functions and routes from prod (three outages on 2026-07-15).

- **Deploy ONLY via `packages/convex/deploy.sh`. Raw `npx convex deploy` is banned.** The script refuses a tree behind codecast-sh/codecast main, keeps the repo-root `.env.local` from hijacking the CLI, typechecks, and holds a lock so overlapping runs wait. When it refuses because no machine has room to typecheck, deploy again later; never work around it.
- **The dev watcher pushes to prod too.** It is `packages/convex/scripts/gated-push.ts`, started by `dev.sh`; never run a raw `convex dev`, which shipped a `ReferenceError` to prod on 2026-09-21, and don't start the watcher by hand from `packages/convex`. If `dev.sh` refuses to start it from a stale tree, pull; it starts by itself afterwards.
- **A clean `git status` is NOT a freshness check.** Deploy only from a superset of origin/main. If you are testing unpushed functions, push them early: any other superset deploy reverts what is not on origin/main.
- **Every push prints what it drops from prod, then goes ahead regardless.** Read that list. Only a tree without the held list of the shared folders is refused. A `deploy_dropped_work` notification means a push dropped work of yours that went out uncommitted or through the watcher: commit and push it, then redeploy, or let it go.

How the freshness check, push records and typecheck fallback work: `packages/convex/AGENTS.md`.

### Deploy convex BEFORE you push

Web rebuilds on every push to main; Convex ships only when `deploy.sh` runs. A push that adds a function and the web code calling it therefore breaks the live site until the backend follows ("Could not find public function" throws in render; on 2026-08-11 it took out the whole conversation header). `cast flow run` deploys in the right order. `cast line merge` does not, so it refuses such a change and names the change flow. For a commit pushed by hand, run `packages/convex/deploy.sh` from a tree holding the change **before** it is pushed; a tree AHEAD of origin/main is safe and expected.

A query that merely ENRICHES a surface (pills, badges, chips, name lookups) goes through `useStoredQuery` (`packages/web/hooks/useStoredQuery.ts`), never plain `useQuery`: it never throws in render, and it paints the last answer from the store.

### Removing what a running client calls

Open tabs, the phone app and older CLI binaries keep calling old names after a deploy. A change that removes or renames a public function, HTTP route or dispatch action keeps a thin alias that forwards to the new code, and files a task to delete it after the next CLI release. Delete the alias then.

### Migrations and backfills

A backfill runs by hand after the deploy, and passes keep running in the gap, so:

- **Code reads correctly before its backfill runs.** A new field is optional, and every reader falls back to what old rows hold.
- **A backfill is idempotent**, also after people have edited rows. It defaults to a dry run, pages through the table (`auto: true` schedules the next page) and returns counts.
- **Run it right after `deploy.sh`** with `packages/convex/run.sh <module>:run`, dry run first. Confirm by reading the rows (`packages/convex/run.sh data <table>`), not the return value. Name the command in the change's handoff, and once nothing reads the old field, delete the backfill and the field in a follow-up.

## Prompt dry runs

Run any headless `claude -p` that grades a prompt through `packages/cli/scripts/prompt-dry-run.ts`, never a bare `claude -p`: the daemon syncs every transcript under `~/.claude/projects`, so a bare run lands in the founder's inbox, and only the harness isolates it and refuses its writes. `--model` is required; the script's header documents the rest. Don't edit the harness or its guard while a run is alive (bash reads a script as it runs). To grade a prod prompt against real moments, use `./evals`, which drives this harness.

## CLI releases

A CLI commit landing on main releases itself: Ashot's Main Mac cuts and signs the darwin binaries, a codecast Linux host finalizes, and nothing is published until the commit's CI is green. The server cuts on GitHub by itself when that Mac is offline as the send is asked for, has not picked it up in 4 minutes, took it and then went offline for 10 minutes before its run began, or stopped it for want of room before the command ran.

- **Dispatch a GitHub cut by hand only when those waits have passed and the deploy still shows no GitHub run.** A second cut races the server's for the same version tag.
- **Never commit a version bump.** A release's version lives on its tag, and `packages/cli/package.json`'s is frozen.
- The signing certificate never leaves that Mac's login keychain (sd-5228), apart from the GitHub fallback's repo secrets and the escrow copy. Never run the browser-branding test there: it swaps the account's default keychain for about a minute.
- `packages/cli/scripts/deploy.sh` is the laptop path and the only one that publishes the npm and Homebrew mirrors.

Before you touch the release scripts or workflows, debug a release, cut one by hand or rotate the certificate, read `docs/architecture/cli-releases.md`.

## Workspace access vs routing

Two separate fields; conflating them is the bug class this design replaced.

- **`workspace` is ACCESS**: `team:<id>` or `user:<id>`, written at create time by `computeWorkspaceKey`, recomputed only when a linked conversation's visibility changes. Every read, server and client, is one equality against the viewer's key.
- **`team_id` is ROUTING**: which team's inbox, feed and notifications a row flows to. It grants nothing.

**No access path may read `team_id`; no routing path may read `workspace`.** "Routed to team T, readable only by its owner" (`team_id: T`, `workspace: user:<owner>`) is a product requirement. Two deliberate exceptions: the sync log's delivery side (`packages/convex/AGENTS.md`), and the pages published with a decision, which open for the decision's whole team besides its readers (`decisionPageTeam` in `convex/lib/decisionTeam.ts`, sd-7973).

**Reads may default, writes must be explicit.** A wrong guess on a write puts a row in a workspace nobody was looking at. Use `resolveWorkspaceForRead` / `resolveWorkspaceForWrite` in the CLI, `resolveTeamForRead` / `requireTeamForWrite` in chat.

**Personal is a positive value:** `user:<viewerId>`, never "absence of team_id". An unresolved viewer matches NOTHING, and an unknown key variant grants no access. Never read `activeTeamId || currentUser.team_id` as a workspace pointer: an unset pointer IS the personal workspace.

**A session's folder decides its workspace, and only the person crosses it.** The folder's rule (`directory_team_mappings`, `resolveTeamForPath`) is the person's word; an unmapped folder such as `~/.claude` is personal. Anything the system infers or defaults (a model's guess, a heuristic, an inherited link, a share, the org it is told it sits in) stays in that workspace; never fill a session's missing team from the active-team pointer. Only an explicit act crosses: a hand move onto another workspace's priority, a `--team`, a Share.

**Go through the chokepoints.** Guard tests fail on raw enumeration and on mirror-only writes.
- Server reads: `createDataContext` / `scopedFetch` (`convex/data.ts`).
- Conversation visibility writes: `patchConversationVisibility`. A raw `ctx.db.patch` of `is_private`, `team_visibility`, `team_id` or `auto_shared` leaves linked work items with a stale key.
- Client enumeration: `useWorkspaceCollection`.
- Web team switch: `useSwitchWorkspace`, which writes `users.active_team_id` AND the `clientState.ui` mirror; the mirror alone desyncs the CLI.

**Do NOT "finish the migration" by deleting `teamVisibleConvTeam`.** Conversations keep their own visibility axis by design (`packages/convex/AGENTS.md`).

## Writing for users (docs, blog posts, marketing pages)

Read `docs/brand/facts.md` before claiming anything about codecast in public, and `docs/brand/voice.md` for how it should sound. When a fact there has gone stale, fix it in the same change. Describe a feature the way people meet it in the app (web, desktop, phone), with screenshots of the real UI. A CLI command is at most a small aside; when a feature is CLI-only today, say so plainly. Before writing a post, guide or chapter, read `packages/web/app/(marketing)/AGENTS.md`.

## UI conventions

**Before you build or change any screen, web or phone, read `docs/ui-conventions.md`.** In short: name the job the person came to do and its one primary action, then cut everything else. A screen is an app, not a document.

- Anything that says it waits on the person can be acted on or opened right there. A dead end is a bug.
- **A consequential press is never one bare click.** Spending money, starting agents or runs, granting, sharing, publishing, shipping, merging and anything hard to undo go through the shared confirm flow (`components/consequential`). The only exceptions: Ship on a change flow whose own gate asks a person when one is needed (a flow that asks on every run, a risky checkout and a Ship that starts several runs still confirm), and Start or Resume on one task (several at once still confirms). `docs/ui-conventions.md` has the detail. Turning such a thing off stays one press.
- Every page about one thing has its own address and a Share button (`ShareControl`).
- Keyboard keys always render as `<KeyCap>`.
- Verify by doing the job on real data; a typecheck or a tidy screenshot proves nothing.

**The phone app never opens a codecast web page** (Ashot, 2026-11-19): the reader lands signed out or lost. Every codecast destination opens a native screen; when none exists, build it in the same change, never `openWebPage`, `openInAppBrowser` or an "Open on the web" item. The browser is only for pages that are not ours, an OAuth sign-in, and the plain Open in browser control beside a published page's native view. A new notification type, wherever you add it, gets a route in `mobileNotificationRoute` (`packages/mobile/lib/linkRoutes.ts`) and a case in `packages/mobile/lib/linkRoutes.test.ts`.

## Mobile bundle and native modules

These crash or roll back the app on people's phones, and code in `packages/web` and `packages/shared` can cause them too. Details and guard tests: `packages/mobile/AGENTS.md`.

- **Never statically import a native package that is not in the baseline of `packages/mobile/lib/nativeDeps.guard.test.ts`.** An OTA update runs new JS on older binaries, where that import kills the app at boot. Load it through `optionalNative` inside the function that needs it, and handle `null`. A new native package also needs a new binary build.
- **One copy of every native package.** Add a package the bundle needs to mobile's `package.json`; never rely on a transitive copy.
- **A file in `packages/web` that mobile can reach imports by relative path, never `@/`**, which Metro resolves to `packages/mobile`.
- **Build simulator binaries with signing allowed**, never `CODE_SIGNING_ALLOWED=NO`: without entitlements nobody can sign in.
- `Text` and `TextInput` come from `packages/mobile/components/Themed`, never from `react-native`.

## Store (inboxStore)

**Before you write code that reads or writes server data in web or mobile, read `packages/web/store/AGENTS.md`.** It says how to add a collection, a feeder or an action, and how to read state. Read it too when a view jumps to another session by itself (`__navLog()` names the writer).

- **Local-first is the law.** Every piece of server data a surface renders lives in the store, and the surface reads the store. A Convex query only feeds it. Never gate paint on `result === undefined` when the store could hold the answer. **Hard rule: no component reads a Convex subscription directly.** Feed a collection from a hook, or use `useStoredQuery`; `packages/web/lib/__tests__/directSubscription.ratchet.test.ts` fails anything else.
- **Every fact has exactly one home.** Never keep a second writable copy; derive it at read time. Collapse a duplicate you find rather than sync the copies.
- **A person's action shows at once, from the store.** Write it on the draft in an `action()`, never with a raw `set()`; the server echo reconciles later. Add no parallel optimistic state, timers, reconciliation effects or pending locks.
- **Never subscribe an always-mounted component to a whole high-churn collection or row** (`s => s.sessions`): heartbeats re-render it every tick, which pegged the sidebar at 70% of the main thread. Subscribe to a wake signature (`store/wakeSig.ts`).
- **A draft never outlives its action.** A draft proxy copied into a synced collection or kept by a memo throws "proxy that has been revoked" later; it has crashed the sidebar.
- **A list row, and the Convex query that feeds it, carries only what a list draws.** A heavy field goes in a detail collection: a `tasks` row never has `comments`, a `pullRequests` row never has `files`, `commits` or `checks`.
- **One window syncs, the rest replicate.** A global feeder mounts inside `HostFeeders` or gates on `useIsSyncHost()`.
- When a renderer learns something new, add its row to the render gallery in the same change (`packages/web/AGENTS.md`).

## Typing budget

Typing in the composer stays as cheap as typing in a bare text field, with thousands of sessions cached. `packages/web/scripts/typing-guard.sh` holds the budget before every ship that touches web, shared or platform code, and in CI. When it fails, fix the cost it names; never loosen the budget. What it forbids: `packages/web/AGENTS.md`.

## React Compiler (web)

The web build compiles only the files in `REACT_COMPILER_SOURCES` (`packages/web/plugins/reactCompiler.ts`). In a listed file, a clock, store, `localStorage` or late-filled table read made while rendering, inside a helper or a function a hook returns included, freezes on screen. Before you edit a listed file or add one, read `packages/web/AGENTS.md`.

## Prompt evals (`evals`)

`./evals` replays the prod prompts in this tree against frozen codecast
moments and grades the replies. The loop: freeze a moment, run `check` for a
baseline, edit the prompt, `check` again. `./evals --help` and each
command's `--help` carry the details; `./evals doctor` says what is missing.

- Claim a prompt win only when `check` prints `separated: better`.
- A correction a person typed to an agent is a test of the guidance:
  `./evals corrections find` drafts one per correction, `corrections freeze`
  makes them freezes, and `./evals climb guidance` rewrites the guidance
  until they pass, with every other guidance freeze as a guard.
- Real data (freezes, runs, labels) lives in `EVALS_HOME`, never in git: this
  repo is public. Only synthetic fixtures are committed.

<!-- /platform-evals -->
