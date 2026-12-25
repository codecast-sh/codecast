# Codecast

## Working directory

Work directly in the main checkout. Other sessions may have uncommitted work in the tree — scan `git status`/`git diff` before editing shared files and never revert changes you didn't make.

Take a worktree only when parallel edits would collide, and make it with `cast ws acquire <name>`, or `cast spawn --subagent --isolated` for a worker. Either puts it at `.codecast/worktrees/<name>` on branch `codecast/<name>`, copies the gitignored env files `.codecast/workspace.toml` lists, runs `bun install` and gives it its own `PORT_WEB`, which `cast dev` serves on. `cast ws destroy <name>` removes it once its work has landed. Never make one with a raw `git worktree add` or at a path of your own (`~/src/worktrees`, `~/src/scratch`): such a tree has no env files or ports, and the worktree cleanup never reclaims it.

The convex package's `.env.local`, copied into every worktree, holds the prod admin key, so any Convex CLI command run there (`convex codegen`, `convex dev`) pushes that tree's whole function set to prod and reverts whatever main has that it lacks. Run none in a worktree: typecheck against the committed `_generated`, and deploy only through `deploy.sh` from a tree that contains origin/main.

## Shipping

Every finished change is owned end to end by the session that made it, from implementation through deploy and production validation. When your work is verified locally, run `cast flow run` from your session. It commits your own edits (only the files and lines you wrote; other sessions' work in the shared checkout stays where it is) and takes that commit to main with no pull request: Check typechecks it, Local CI runs CI's own checks on it, an independent reviewer reads it, Land rebases it onto the newest main, deploys Convex first when it touches the backend, and pushes, and Deploy waits until every touched target is live. Whatever Local CI or the reviewer finds comes back to you as your next turn; fix it and end the turn, and the run goes on by itself. Don't push main by hand and don't leave finished work uncommitted for someone else to ship. Work that is not finished stays uncommitted until it is.

Main deploys itself. Web rebuilds on every push, the backend went out at Land, the phone app and the desktop app are sent by the server once CI on main is green, and the CLI as its commit lands, released only once its CI passes (`policy = "auto"` in `.codecast/deploy.toml`), so nobody presses deploy. CI runs on main again after each landing: when it goes red under your change, fix it forward straight away, since every later deploy waits on green. Once the change is live, the run wakes your session to monitor and validate it in production (check the live surface, `cast events`, logs, and metrics, or arm a trigger if validation needs a soak window), fix forward or roll back on regressions, and pin `cast state --status done` once validated.

## Vendored platform packages

`platform/packages/` is a GENERATED mirror of the shared `@platform/*` packages whose canonical home is `~/src/platform`. Never edit it by hand: change the canonical copy, then run `scripts/vendor-platform.sh` to refresh the mirror (`--check` reports drift). The script also purges bun's `node_modules/.bun/@platform+*` copies and `packages/web/node_modules/.vite` and reinstalls, because bun keeps serving the stale copy and vite the stale module graph otherwise. A running dev server restarts itself when that cache disappears (`plugins/depsCacheGuard.ts`); never delete the cache under a live server without that plugin, or every dep it has not served yet answers 504 "Outdated Optimize Dep". The mirror exists because Railway, the CLI release workflow and the desktop build all run from a fresh clone, so every `@platform` dep must point inside the checkout (`file:../../platform/packages/<name>`), never at `~/src/platform`. The package set is derived from the workspace `package.json` files, so adopting a new platform package is one dep line plus a rerun. A real vendor run also rewrites `platform/package.json`, the mirror's own workspace root generated from the canonical repo's root, `platform/tsconfig.base.json`, the base every mirrored tsconfig extends, and `platform/vendor-manifest.txt`, a content hash per mirrored package and of those root files; commit them with the mirror. CI cannot run `--check`, because a runner has no `~/src/platform`, so the `test-platform` job runs `--check-manifest` instead: it re-hashes the mirror against that manifest and re-reads the dep lines the mirror was generated from, which catches a hand-edited mirror, a package adopted without a rerun, and a dep pointing outside the checkout. The same job runs `scripts/vendor-platform.sh --test`: it installs the mirror once as that workspace, the way the canonical repo installs, so a package's `@platform` peer resolves to its mirrored sibling rather than npm and the shared test tooling sits at the root; then it runs every mirrored package's own `bun test` and names each red one. The repo's own lockfile never sees the mirror's workspace.

## Typechecking

Typecheck with `cast check`; never run `tsc --noEmit` yourself. This tree's programs are listed in `.codecast/check.toml`: `cli`, `web`, `convex`, `mobile`, `sim`, `evals`, `playground` and `ci-scripts` (the CI and release scripts under scripts/ci). `cast check` runs only those whose program holds a file this tree changed since it forked from origin/main, or one beside it (committed or not; all eight when nothing changed, and evals with any cli change, since it compiles cli files), `cast check --all` runs all eight, and `cast check web` runs one. A fresh `tsc` for each session builds the same program again every time: thirty of them across two repos on 2026-09-17 put this machine into swap and stalled everything on it, Chrome's extension included. Run test files directly (`bun test <file>`), and keep whole suite runs rare, because they are the other load the machine cannot absorb in parallel. `cast install check` adds the full command reference to your global instructions.

A watcher built while other sessions were editing several packages keeps checking the half-written tree it first saw: it reports "has no exported member 'X'" for exports present on disk (once 9 errors in `cli` and 25 in `mobile` while `convex` was clean on the same files). When a check is red with errors nobody wrote, confirm the code on disk, then run `cast check <project> --fresh` before changing anything.

## Tests

Each package's test guidance is in its own `AGENTS.md` (`packages/web`, `packages/cli`, `packages/convex`, `packages/mobile`). A flaky test is fixed or deleted within 14 days of being quarantined; the policy and the list are in `QUARANTINE.md`.

## Git history

Keep history flat — rebase, never merge. Pull with `git pull --rebase` (never plain `git pull` when it would create a merge commit), and bring branches up to date with `git rebase origin/main` instead of merging main in. Merge commits from routine syncing don't belong in the log.

## Convex deploys

Convex deploys push whole-tree snapshots: a tree behind origin/main doesn't just lack new code — it DELETES newer functions and routes from prod on push (three separate prod outages on 2026-07-15).

- Deploy ONLY via `packages/convex/deploy.sh`. It fetches the `codecast-sh/codecast` remote (`scripts/convex-base-remote.sh` picks it: `$CONVEX_FRESHNESS_REMOTE`, else whichever remote fetches codecast-sh/codecast, else origin, so a fork clone's stale origin never passes), hard-fails if the tree is behind its main (naming the missing commits), moves the repo-root `.env.local` aside for the deploy (its `CONVEX_DEPLOYMENT=anonymous` pointer hijacks the CLI away from prod) and restores it after, and holds a lock (`.git/convex-deploy.lock`) so overlapping runs wait instead of pushing out of order. **Raw `npx convex deploy` is banned.**
- The dev watcher pushes to prod the same way. It is `packages/convex/scripts/gated-push.ts` (behind `bun run dev`), never a raw `convex dev`: a push waits for 3s of quiet in `convex/`, refuses a tree behind origin/main, runs the whole-program typecheck, pushes once, and pushes again if files moved under it. A raw `convex dev` bundles the tree and typechecks the disk afterwards, so two saves seconds apart shipped a `ReferenceError` to prod on 2026-09-21. `dev.sh` refuses to start the pusher from a stale tree and prints the pull instruction (web keeps running; it starts automatically after the pull). Don't start it by hand from `packages/convex`.
- A clean `git status` is NOT a freshness check — deploy only from a tree that is a superset of origin/main. If you're testing unpushed functions, push them early: any other superset deploy reverts whatever isn't on origin/main.
- Every push is recorded, and says what it drops. Before pushing, both paths run `packages/convex/scripts/prod-diff.ts`, which reads prod (read-only) and prints each function, route, index and table prod has that the tree lacks, next to the recorded push that put it there (`cast ship added-by`); the push goes ahead regardless. A `deploy.sh` push is a deploy (`cast line deploy show dp-N`) carrying its machine, uncommitted file count and what it added and dropped. A dev watcher push is not a deploy: it is a dev push, kept apart from deploys (one per person, machine and commit until the next deploy), and the Deploys page and `cast line deploy targets` show it as uncommitted work running on top of the live deploy. When a push drops what someone else's uncommitted or watcher push added, that person gets a `deploy_dropped_work` notification (not when a later clean deploy whose diff read prod after their push kept the work, and at most once per dropper and kind of push in six hours): commit and push the work, then redeploy, or let it go. `deploy.sh` reads the diff before its typecheck, so a push another machine makes during a long typecheck is not in that list. Recording needs a cast that knows `cast ship mark --via`; with an older one the watcher records nothing and `deploy.sh` records the push without its changes.
- Both push paths typecheck through `cast check convex` (`packages/convex/scripts/typecheck.ts`) and push with the Convex CLI's own typecheck disabled, so a deploy's whole-program pass counts against the machine's typecheck memory budget instead of running a second, unbudgeted tsc beside it (on 2026-12-21 that took offload-2 out of memory for 30 minutes mid-Land). When this machine gives no verdict (no-room, a full queue, a dead watcher, a pass past its wait), `deploy.sh` has a host with room check the tree (`cast check --elsewhere`) and takes its verdict; a queue still full here is asked again for 15 minutes; only then does it refuse with cast's reason, rather than run tsc anyway: deploy again once a machine has room. The dev watcher asks no host: its push waits for a later try. A plain tsc runs only where cast is not installed. `deploy.sh` skips this typecheck in one case: a Land whose landing CI passed the commit names it in `CAST_LANDING_CI_SHA`, that commit is HEAD, and the backend's sources (`packages/convex/convex`, `packages/shared`, `platform/packages`) have no uncommitted edits.

### Deploy convex BEFORE you push

The two halves ship on different clocks. Railway rebuilds web on every push to main. Convex ships only when `deploy.sh` runs. A push therefore delivers the new client immediately and the new backend not at all.

Any commit that adds a convex function AND the web code calling it opens a gap. Inside it the live site asks for a function prod does not have, and convex answers "Could not find public function". Convex treats that as terminal, so `useQuery` re-throws during render and the component that subscribed drops into its ErrorBoundary. On 2026-08-11 that took out the entire conversation header, because a header pill asked for `devices.getConversationMachine`.

Ship closes the gap itself. A session's Ship and the checkout's Ship run the change flow (`.codecast/workspace.toml` `[ship]`), whose Land (`cast ship land`) runs `deploy.sh` from the change rebased onto origin/main before it pushes, and whose Deploy waits for every other target the change touches (`.codecast/deploy.toml`). A line run's own merge (`cast line merge`) runs no such step, so it refuses a change a before-merge step covers and names the change flow instead. A commit pushed by hand gets no such step either: for that, run `packages/convex/deploy.sh` from a tree holding the change **before** it is pushed. Deploying a tree that is AHEAD of origin/main is safe and expected — `deploy.sh` refuses only trees that are behind.

Web carries a second layer of defence. A query that merely ENRICHES a surface goes through `useQueryNoThrow` (`packages/web/hooks/useQueryNoThrow.ts`), never plain `useQuery` — pills, badges, chips and name lookups all qualify. The test is what the component should show if the answer never arrives: if it can still render something honest, use the hook; if the surface is meaningless without the data, plain `useQuery` is right and the ErrorBoundary is the intended outcome.

### Removing what a running client calls

Open tabs, the phone app and older CLI binaries keep calling the old names after a deploy: a removed public function, HTTP route or dispatch action fails for them ("Unknown dispatch action", a 404) until they update, and a CLI only updates with the next release. So a change that removes or renames one keeps a thin alias that forwards to the new code, and files a task to delete it after the next CLI release. Delete the alias then; it is a deploy aid, not an interface.

### Migrations and backfills

A backfill runs after the deploy, by hand, and passes keep running in the gap, so:

- **Code reads correctly before its backfill runs.** A new field is optional, and every reader falls back to what the old rows hold (a list keeps ordering by the old field while the backfill has not reached a row). Then the backfill's timing is never a correctness question.
- **A backfill is idempotent:** a second run, or a run after people have edited rows, changes nothing that is already right. It defaults to a dry run, pages through the table (`auto: true` schedules the next page), and returns counts.
- **Run it right after `deploy.sh`** with `packages/convex/run.sh <module>:run`: the dry run first, then the real one. Confirm by reading the rows (`packages/convex/run.sh data <table>`), not the return value. Name the command in the change's handoff, and when nothing reads the old field any more, delete the backfill and the field in a follow-up.

## Test sessions and prompt dry runs

Test sessions are evidence for the session running the test. Keep smoke tests, doctor self-tests, echo probes and other disposable sessions out of the person's inbox. The session creating or running the test owns this, including when the test uses a stub that cannot follow instructions. Prefer the existing isolated harness; when testing requires a real synced session, stash that session with `cast stash <id>` as soon as its ID is available and verify it stays hidden when the test finishes or fails. Preserve useful evidence and report results or requests for human help in the originating session. A failed test does not make its disposable session a separate human task. Keep sessions the person explicitly asked to follow visible.

Run any headless `claude -p` that grades a prompt through `packages/cli/scripts/prompt-dry-run.ts`, never a bare `claude -p`: the daemon syncs every transcript under `~/.claude/projects`, so a bare run lands in the founder's inbox, and only the harness isolates it and refuses its writes. `--model` is required. The script's header documents its flags, isolation and output files. Don't edit the harness or its guard while a run is alive (bash reads a script as it runs). To grade a prod prompt against real moments, use `./evals`, which drives this harness.

## CLI releases

Codecast's own machines cut CLI releases, and GitHub's release workflows run only as the fallback below. The `cli` target in `.codecast/deploy.toml` starts at merge (`start = "merge"`): the server sends it when a CLI commit lands on main, while its CI still runs or before the pool has started it, through `scripts/cut-cli-release.sh --runner codecast`, which runs `scripts/cli-release-codecast.ts`. That driver cuts the commit at once, waits for its `codecast-ci` verdict, and finalizes only on green; a red verdict stops the release with nothing published, and one that comes while the cut runs ends the cut there (`scripts/ci/release-ci-watch.ts`). It runs the same two release workflows with codecast's runner (`cast ci run --workflow`):

- **Cut, on Ashot's Main Mac.** `cut-cli-release.yml` with `.codecast/release/cut.toml` builds the two darwin binaries, signs them with the Developer ID identity in that Mac's login keychain, verifies them and uploads them zstd-compressed to R2's staging prefix (the Mac's uplink sets that upload's time; finalize unpacks them and checks the manifest's hashes). The certificate never leaves that keychain (sd-5228), and the target's `machine` key pins the send to it.
- **Finalize, on the codecast Linux host i-0c3c67768a6569a50** (reached with `cast run --host`). `finalize-cli-release.yml` with `.codecast/release/finalize.toml` builds the linux and windows binaries from the source commit, gates on the codecast CI verdict, then verifies the darwin pair's hashes, writes the immutable objects, tags the source commit, creates the GitHub release and publishes `latest.json`, signed with the key in the Codecast vault (`cli-release-manifest-signing-key`).

A release's version lives on its tag alone: nothing is committed to main, and `packages/cli/package.json`'s version is frozen (a build writes the release's into its own tree). The driver allocates each version as one past the highest of the v* tags, `latest.json` and the versions that Mac has handed out (`scripts/cli-release-version.ts`); GitHub's cut (the server's fallback, or one dispatched by hand) takes one past the tags and `latest.json`. Gaps are fine. A CLI run from source reports the newest release tag its repository holds (read from the tag files, since every command asks), or package.json's version when that is higher (`packages/cli/src/cliVersion.ts`). The server keeps one cli send open at a time; the Mac's lock covers the version and the cut, since GitHub's fallback cut can still run beside a Mac cut. `latest.json` only moves forward: finalize publishes it only over an older release (a lower version, built from a commit the new source holds), under a lock on the host and an R2 conditional write, and a release that finishes after a newer one leaves it alone, its deploy closed as carried by that one.

The release's CI gate (`scripts/ci/release-ci-verdict.ts`) reads the commit's verdict by the rule every deploy target uses: codecast's pool verdict (`runner:codecast-ci`), or, when the pool has not judged the commit 10 minutes after its push, GitHub's run of `ci.yml` (`runnerOrFallback` in `packages/shared/contracts/deployTargets.ts`). A slow or broken pool therefore never holds a release while GitHub's CI still runs; once Actions is off, the pool's verdict is the only one. A finalize on GitHub (the fallback below) reads the pool's verdict from the commit status `codecast/codecast-ci` that codecast's GitHub App posts (`packages/convex/convex/ciStatus.ts`), and decides on GitHub's `ci.yml` when the commit has none, or when it is still pending 10 minutes after the push. The App can post it only once the codecast-sh organization has accepted its `statuses: write` permission.

`bun scripts/cli-release-codecast.ts --dry-run --mac local --linux host:i-0c3c67768a6569a50` builds, signs and verifies everything and publishes nothing. The browser-branding test does not run on the Main Mac, because it swaps the account's default keychain for about a minute.

When the Main Mac is offline as a send is asked for, has not picked it up in 4 minutes, took it and went offline for 10 minutes before its run began, or stopped it before the command ran for want of room (device busy, short of memory), the server cuts the release on GitHub itself (the target's `fallback_workflow`; docs/architecture/deploys.md DP13): it dispatches `cut-cli-release.yml` at main's head with the deploy named in its run-name, the cut dispatches finalize, and the deploy goes live when `latest.json` names a commit holding it. Those workflows sign with the certificate and its passphrase in the repo secrets `MACOS_SIGN_CERT_P12` and `MACOS_SIGN_CERT_PASSPHRASE`. Dispatch one by hand (`gh workflow run cut-cli-release.yml -R codecast-sh/codecast`, `-f dry_run=true` to publish nothing) only when the server's fallback did not run: the deploy shows no GitHub run. A second cut beside the server's races it for the same version tag. To rotate the certificate: export a fresh `.p12` from Keychain Access on Ashot's machine (the escrow copy), replace both secrets, and import it into the Main Mac's login keychain.

`packages/cli/scripts/deploy.sh` is the laptop path. It is also the only path that publishes the npm package and the Homebrew tap; both are mirrors, and R2 plus `latest.json` are the real release. Details in `docs/GETTING-STARTED.md` under "Cut a release from CI".

## Workspace access vs routing

Two separate fields, and conflating them is the bug class this replaced.

- **`workspace` is ACCESS.** One stored value per row: `team:<id>` or `user:<id>`. Written at create time by `computeWorkspaceKey` (`convex/lib/access.ts`), recomputed only when a linked conversation's visibility changes. Every read — server and client — is one equality against the viewer's key.
- **`team_id` is ROUTING.** Which team's inbox, feed and notifications a row flows to. It grants nothing.

**No access path may read `team_id`; no routing path may read `workspace`.** A source-level test enforces the first. The sync log is the one deliberate exception on the delivery side: `sync_actions.scope_key` (which readers a row fans to) derives from access facts, and `sync_actions.access_key` is a write-time copy of `workspace` read only by `syncLog.getRange`'s per-caller projection — the stamp is built by `accessStampFor` in `lib/access.ts`, and `canAccessTask/Doc/Plan/Project` are defined as evaluating that same stamp, so the log and the byIds queries cannot disagree (docs/architecture/sync-log-cargo.md E4). This is what makes "routed to team T, readable only by its owner" expressible (`team_id: T` + `workspace: user:<owner>`) — granular privacy inside a team is a product requirement, not an accident.

**Reads may default, writes must be explicit.** Guessing on a read costs a re-run; guessing on a write puts a row in a workspace nobody was looking at. The CLI splits this (`resolveWorkspaceForRead` / `resolveWorkspaceForWrite`), as does chat (`resolveTeamForRead` / `requireTeamForWrite`).

**Personal is a positive value.** `user:<viewerId>`, never "absence of team_id". An unresolved viewer matches NOTHING — never everything. Unknown key variants (a future `restricted:`) grant no access. Never read `activeTeamId || currentUser.team_id` as a workspace pointer: an unset pointer IS the personal workspace, and that fallback makes personal unreachable.

**A session's folder decides its workspace, and only the person crosses it.** The folder's rule (`directory_team_mappings`, `resolveTeamForPath`) is the person's word on where a session's work belongs: an unmapped folder such as `~/.claude` is personal. Anything the system infers or defaults about a session or what it makes (a model's guess, a heuristic, an inherited link, a share, the org it is told it sits in) stays in that workspace; never fill a session's missing team from the active-team pointer. Only an explicit act crosses: a hand move onto another workspace's priority, a `--team`, a Share.

**Go through the chokepoints.** Server reads: `createDataContext` / `scopedFetch` (`convex/data.ts`). Conversation visibility writes: `patchConversationVisibility` — a raw `ctx.db.patch` of `is_private`/`team_visibility`/`team_id`/`auto_shared` leaves linked work items with a stale key. Client enumeration: `useWorkspaceCollection`. Web team switch: `useSwitchWorkspace` (writes the canonical `users.active_team_id` AND the `clientState.ui` mirror — mirror-only desyncs the CLI). Guard tests fail on raw enumeration and on mirror-only writes.

**Do NOT "finish the migration" by deleting `teamVisibleConvTeam`.** It survives in exactly two correct roles: the writer inside `computeWorkspaceKey`, and the visibility rule for CONVERSATIONS, which keep their own graduated axis (`is_private`, `team_visibility`, membership visibility, redaction) and have no workspace key by design. Two axes on purpose: membership (binary) vs activity visibility (graduated). A table earns `workspace` only if a row can meaningfully be private to its owner inside a team — work items yes, session insights and pull requests no.

`teamScopeSweep` is the reconciler: it recomputes every key and reports disagreement, so staleness is provable rather than assumed.

## Writing for users (docs, blog posts, marketing pages)

Read `docs/brand/facts.md` before claiming anything about codecast in public, and `docs/brand/voice.md` for how it should sound. When a fact in facts.md has gone stale, fix it in the same change.

Most people use codecast through the app (web, desktop, phone), not the CLI. User-facing writing describes a feature the way they meet it: the screen, the menu, the button, what it shows and what happens next, with screenshots of the real UI. A CLI command can appear as a small aside for people who script or for agents, never as the spine of a piece, its section headings, or its main illustrations. When a feature has a UI, show the UI; when it is CLI-only today, say so plainly rather than presenting terminal output as the experience.

Blog posts, documentation guides and field-manual chapters are markdown. A page is a row in its section's registry (`blog/posts.ts`, `documentation/guides/guides.ts`, `blog/field-manual/chapters.ts` under `packages/web/app/(marketing)/`) plus `content/<slug>.md` beside it; routes, the sitemap, RSS, social cards and llms.txt all follow from the row. `content/SiteMarkdown.tsx` renders every section, and its header lists what the markdown can hold beyond the usual (captioned and wide screenshots, terminals, prompts, small card shots, keycaps, end notes after a final `---`); anything bespoke is a named export of `figures/<slug>.tsx` placed with a ```figure fence. `draft: true` keeps a row off the site except on a dev server, and a future date holds it back until the first deploy on or after that day. `lib/__tests__/siteContent.test.ts` fails on a row without a body, a body without a row, a figure that is not exported and an image missing from `public/`.

## UI conventions

**Design from the person's job, then cut everything else. A screen is not a book or a doc.** Every screen, panel and dialog exists for something a person came to do. Before building one, name that job and its one primary action, then judge the result by whether a person who knows nothing of the code can finish the job there, fast, without reading. A screen that only looks organized has failed.

- **A screen is an app, not a document.** State lives in structure, numbers, color, grouping and a control's own state; each element's words fit a glance: a name, a value, a state. A sentence on a screen means the structure that should carry it is missing. Find that structure, or cut the sentence; reading belongs in a doc, a report or a message, never in a panel, a row, a cell or a dialog.
- **Show the real thing, whole.** When a screen is about something (a conversation, a finding, a fix, a decision), the person can open that thing itself, complete, in one step. Summaries, truncated quotes and labels that name it without opening it are not a view of it.
- **Every page about one thing has its own address and a Share button.** A task, plan, doc, conversation, call, replay, issue, run or any other object a person might send to someone opens at a URL that names it (and the moment or view inside it, when the page has one), and its header carries `ShareControl` (`components/ShareControl.tsx`), which copies that address and sends it to chat. A page drawn as a pane under another route shares the object's canonical path, never the address bar. `lib/__tests__/objectPageShare.guard.test.ts` maps every entity type to the file that draws its page and fails when that page drops the control or a new type has no entry.
- **Every place that says something waits on the person lets them act on it right there.** A label, badge, count or step that says "you decide", "waiting", "for you" or "failing" with no way to act or open is a dead end, and a dead end is a bug.
- **Nothing on a screen without a job.** Pills, chips, tiles, captions, legends, hint lines and explanatory copy each answer to the person's job or go. Explanatory copy is a last resort for something genuinely complex, never the fix for a control that misleads: change the control. Text written for another reader (an agent-facing manifest or tool description, a prompt, a full error, a route, an id, a CLI command) is data, kept behind the element that names it and opened on demand, never the label.
- **A consequential press is never one bare click.** Anything that spends money, starts agents or runs, grants a capability, shares or publishes, ships or merges, or is hard to undo goes through the shared confirm flow (`components/consequential`), which shows in structure what starts, how much, at what cost, what stays with the person and how to stop it, and asks for a deliberate confirm. Turning such a thing off stays one press. The one exception is Ship on a change flow whose own gate asks a person when one is needed (pl-1075, sd-4635): it is one click, since what sits beside it says what it does (the flow's steps and whether it asks a person, in the session header's picker and on a run's card; the checkout and its finished sessions with their files, on the checkouts page) and what started shows after the press (`shipConfirms`, lib/ship/journey.ts); a flow that asks on every run, a risky checkout and a Ship that starts several runs still confirm. A second exception is Start and Resume on one task (`components/tasks/TaskSessionAction.tsx`, Jason, 2026-12-13): one click starts a session on the task with the person's last agent, or resumes the task's last session when it finished and is theirs, because the hover card and the task header beside it show the task whole and the session's chip replaces the button after the press; starting sessions on several tasks at once still confirms.
- **Verify by doing the job.** Open the screen on real data and complete each job a person comes for, as that person, before calling it done; a typecheck or a screenshot that looks tidy proves neither.

**Keyboard keys always render as `<KeyCap>`** (`components/KeyboardShortcutsHelp.tsx`) — never as plain text or unicode glyphs in the surrounding font (no `⌥K`, `↵ select`, `esc back` as bare strings in hints, footers, or tooltips). Use `isMac` from `shortcuts/` for the modifier name and `formatShortcutParts` when rendering a registered shortcut.

**The phone app never opens a codecast web page** (Ashot, 2026-11-19). Opening one, in the in-app browser sheet or Safari, does not work for the reader: they land signed out, lose their place, or see nothing. Every codecast destination the phone can reach (a notification, a push, a pill, a search hit, a share link, a menu item) opens a native screen. When something has no phone screen, build the screen in the same change; never add `openWebPage`, `openInAppBrowser` or an "Open on the web" item as the answer. Notification and push taps both resolve through `mobileNotificationRoute` (`packages/mobile/lib/linkRoutes.ts`), which maps the web's `notificationHref` to a screen, so a new notification type gets a phone route there and a case in `lib/linkRoutes.test.ts`. The browser is only for pages that are not ours (an outside site, an OAuth sign-in) and for the reader's own explicit ask: a published page's screen carries a plain Open in browser control (`openInBrowser`, `packages/mobile/lib/links.ts`) beside its native view.

**Mobile: `Text`/`TextInput` come from `packages/mobile/components/Themed`, never from `react-native`.** The Themed wrappers are what apply JetBrains Mono app-wide (web parity) and map `fontWeight` to the correct bundled face (`constants/fonts.ts`) — a raw RN `Text` renders San Francisco, and a custom `fontFamily` + `fontWeight` pair silently falls back to the system font on iOS. Nav-level styles (`headerTitleStyle`, `tabBarLabelStyle`) can't use the wrapper: give them an explicit face from `Mono` (e.g. `Mono.semiBold`) and no `fontWeight`.

## Mobile bundle and native modules

**A JS bundle outlives the binary it was written for.** An OTA update runs new JS on binaries built before a native library was added, and a static import of such a library throws during the first JS evaluation, before expo-updates can mark the update launched: the update rolls back in silence or the app dies at boot. So a native package that is not in the frozen baseline of `packages/mobile/lib/nativeDeps.guard.test.ts` is never imported statically. Load it through `optionalNative` (`packages/mobile/lib/optionalNative.ts`) inside the function that needs it, and give every caller a path for `null`. A new native package needs a new binary build; an OTA update can ship the JS that uses it, and that JS must work without it.

**The native bundle holds one copy of every package the app names.** bun keeps a separate install of a package for each set of peers, and a second copy of a native library registers its views twice and crashes ("Tried to register two views with the same name"). `packages/mobile/metro.config.js` resolves every dependency in mobile's `package.json` from the app root, and `metro.config.test.cjs` tests each one. Add a package the bundle needs to mobile's `package.json` rather than relying on a transitive copy.

**Metro applies mobile's `@/` alias to every file it reads, shared web files included.** Inside `packages/web`, a file that mobile can reach must import by relative path: `@/lib/x` there means `packages/mobile/lib/x` on the phone, which either fails the export or binds to a different module. `packages/mobile/lib/bundleGraph.guard.test.ts` walks the native import graph the way Metro does, in seconds, and fails on an unresolvable alias, on an `@/` import in a reachable web file, and on any web route or desktop stage file that reaches the bundle.

**Build simulator binaries with signing allowed.** A simulator build carries its entitlements in a `__TEXT,__entitlements` section of the binary. A build made with `CODE_SIGNING_ALLOWED=NO` has none, every keychain call fails ("A required entitlement isn't present"), and nobody can sign in on it. Check with `otool -s __TEXT __entitlements <App>.app/<App>`.

## Render gallery (every transcript rendering in one conversation)

`packages/web/lib/renderGallery.ts` is one conversation that holds a row of every kind a transcript draws: each user-row kind the classifier returns, markdown blocks and all four phone table layouts, every fence, references alone on a line, each tool family, every `cast` command card, failure banners, compaction progress, workflow events and system subtypes. Both apps draw it, so a renderer change is checked against everything at once, and web against mobile side by side.

- **Look at it.** Open any conversation, then `bun packages/web/scripts/render-gallery.ts --web` (your cast browser tab) or `--mobile [metro port]` (the app on a simulator). The rows go into the local store only and never reach the server; `--clear` removes them. On a simulator, the store shots build (`packages/mobile/store-shots/relaunch.sh`) gives a fixture conversation to load it into.
- **Keep it complete.** When a renderer learns something new (a row kind, fence, tool card, `cast` card, banner, system subtype), add its row to the gallery in the same change. `packages/web/lib/__tests__/renderGallery.test.ts` fails when the classifier, `renderFence`, the tool families, the `cast` card categories, the system subtypes either app checks, or the failure-banner kinds name something the gallery lacks; `packages/mobile/lib/markdown.test.ts` fails when its tables stop covering every phone layout. Fix the gallery, never the test.
- **Build rows with the real producers.** Use a wire format's builder (`formatSessionMessage`, `formatDecisionAnswer`, the banner prefixes, …) when one exists, so the gallery follows the format when it changes.

## Store (inboxStore)

### Local-first is the law

**Every piece of server data a surface renders lives in the store, and the surface reads the store.** A live Convex query is a *feeder*, never a render source: it subscribes in a hook, hands each push to `syncTable`, and the component paints from `useTrackedStore` / `useCollectionRows` / `useWorkspaceCollection` synchronously — a populated cache is the ordinary first paint, and a skeleton is only honest for a genuinely cold cache (`!ready && rows.length === 0`). Never gate paint on `result === undefined` when the store could already hold the answer.

**Every fact has exactly one home in the store.** A field, a membership, a count: it is written in one place, and every other surface that needs it derives it from there at read time. Never keep a second writable copy (the same field on two collections, a list that repeats membership a row flag already holds, a derived twin stored beside its raw field, a component's local mirror of a row) and keep the copies in step by writing both. Copies drift the moment two feeders, two locks or two readers disagree about which one is current, and each drift costs a bespoke reconciler to paper over. When two queries return the same fact, feed both into the one home. When a surface needs a filtered or joined view, write a selector over the home, not a new key. If you find an existing duplicate, collapse it rather than add a sync between the copies.

**Adding a synced collection is ONE registration** in `store/clientSyncRegistry.ts` — persistence, hydration phase, `sync` opts (`isDelta` for windowed/paged channels, snapshot for a query that returns the complete visible set), `indexes`, and `feeds` (the query names that feed it), plus the key's scope in `DATA_SCOPE` (`store/clientSyncRegistry.scope.ts`: `workspace`, `team`, `viewer` or `entity`; a missing one is a compile error). A `workspace` or `team` key is read only through `useWorkspaceCollection` or its named selector (`windowOrgTree`, `teamMembersOf`, `teamInboxIdsOf`), which the workspace-enumeration guard enforces. From that entry the Dexie schema, the sync defaults, the `{}` at boot, the typed store slot, the workspace-enumeration guard and the feed-leakage guard all derive. Then bump `CACHE_SCHEMA_VERSION` (`store/idbCache.ts`) — the signature test tells you when. Feeder: `useSyncCollection(key, api.x.y, args)` (`hooks/useSyncCollection.ts`), or a bespoke `useSync*` hook when a payload fans out. Reader: `useCollectionRows(key, { where, sig, sort })` — subscribe to a signature of the fields you render, never the raw collection ref.

**Registering a `feed` is a promise:** a source-level test (`lib/__tests__/registeredFeeds.guard.test.ts`) fails any file under `app/` or `components/` that subscribes to a registered feed query directly. If it fails on your code, the fix is to read the store and mount the feeder — not to widen the allowlist. Writes are `action()`s that patch the row on the draft and ride a named dispatch side effect (`convex/dispatch.ts`) to the real mutation; a `localFirst` collection then protects the field until the server echoes it.

Every user-visible mutation renders from the local store synchronously — the UI must never wait on a server round-trip to show the result of a user action. The optimistic write happens in the `action()` draft; the server echo reconciles afterward through the sync/pending machinery. For **creates**, write a stub row keyed by a non-Convex id and let the collection's `altKey` config supersede it when the server row syncs back (`beginOptimisticSession`, `createBucket`, `assignSessionToBucket` are the canonical examples). If a feature seems to need an await-then-render flow, it is modeled wrong — restructure it as draft + side effect. `asyncAction` exists so a *caller* can await the server result (e.g. a real id for follow-up writes), never so the UI can.

**The store already provides optimism.** Update the draft through `action()` / `asyncAction()` and render from the store. Do not add parallel optimistic state, timers, reconciliation effects, or handwritten pending locks. Check the existing action and sync paths first; fix a bypass there. Any exception needs a concrete limitation of the default path, not an assumption that optimism must be implemented again.

All store mutations go through `mutativeMiddleware`. Default to `action()` for new functions. Only use raw `set()` for ephemeral UI gestures (modal open/close, palette toggle) that don't touch shared state.

### One window syncs, the rest replicate (sync host)

Exactly one window per origin is the elected sync host (Web Locks; `store/syncReplication.ts`). It mounts the global feeders and owns IDB write-through; every other window is a follower — global feeders skipped (gated on `syncRole`), shared slice applied from the host's BroadcastChannel stream, its own optimistic writes offered back as muts. Full design: `docs/architecture/sync-host.md`.

- **Every registry key is classified** in `REPLICATION_CLASSIFICATION` (`store/clientSyncRegistry.ts`) — adding a registry key without classifying it is a compile error. `pending` never replicates; per-window paging/arrangement keys stay `local`.
- **A global feeder must gate on the role**: mount it inside `HostFeeders` (DashboardLayout) or skip its query via `useIsSyncHost()`. Per-view queries (a conversation's messages, a doc body) never gate.
- **Replicated data enters only through `syncTable`/the store's sync actions** (`applyUpdatesToStore`), so pending protection and merge policies behave as if the rows came from Convex. Never apply replication by raw assignment.
- Followers keep their own dispatch + outbox (writes are unchanged) and never stamp sync-log acks (`syncMeta` replicates from the host).

### Decorators

- `action(fn)` — mutative draft + IDB persistence + server dispatch. The return value of fn flows back to the caller AND to the server as `result`. Default choice.
- `sync(fn)` — mutative draft + IDB persistence, no server dispatch. Use for incoming data sync and local-only bookkeeping.
- Raw `set()` — only for ephemeral state that doesn't need persistence or drafts (modal toggles, transient flags).

Never use raw `set()` to modify `sessions`, `conversations`, `clientState`, `tasks`, `docs`, or `plans`.

**A draft never outlives its action.** When an action commits, mutative revokes every proxy its draft handed out, and the next read of one throws "Cannot perform 'get' on a proxy that has been revoked". A proxy escapes two ways. It is copied into a synced collection, which is frozen whole, so finalize never swaps it out: build the replacement from the plain table, never by spreading the draft (`liftExcludesForIncoming` in chatSlice, `replayOntoPush` in orgSlice). Or a module-level memo keeps it. A memo keyed by input identity is safe, because a proxy key never matches a committed object again. A memo keyed by value signatures is not: the next caller whose signature matches gets the draft's rows (an action's `computeVisualOrder(this)` filled `placeInboxRows`' memo and the sidebar crashed on it). A selector that memoizes on signatures places over `current(draft)` when handed a draft, as `placeInboxRows` does.

### Sync

All incoming data goes through `syncTable(field, data, opts?)`. Don't create per-table sync functions: register the table in `CLIENT_SYNC_REGISTRY` (`store/clientSyncRegistry.ts`, above). inboxStore's `SYNC_REGISTRY` spreads those defaults and only adds store-internal opts (transforms, merge functions, normalize) per key.

- `kind: "collection"` — keyed by `_id`, runs pending filter
- `kind: "singleton"` — single object with merge strategies
- `kind: "list"` — raw array, replaces wholesale
- `kind: "scalar"` — primitive value

Merge strategies for singletons: `"replace"`, `"local_wins"`, `"set_union"`, `"deep_merge"`, or nested `Record<string, MergeSpec>`.

Use `syncRecord(field, id, record)` for single-record updates within a collection.

### Reading state in components

Use `useTrackedStore` — declare deps (what triggers re-renders), access the full state:

```ts
const s = useTrackedStore([
  s => s.messages[id],
  s => s.sessions[id],
  s => s.conversations[id],
]);
// Full state access — read any field, call any getter
const meta = s.conversations[id] ?? s.sessions[id];
const messages = s.messages[id] ?? [];
```

- One subscription per component instead of N separate `useInboxStore(selector)` calls.
- Deps control re-renders (compared via `Object.is` on return values). Non-dep fields may be stale between re-renders — add to deps if freshness matters.
- For non-React code (event handlers, callbacks), use `useInboxStore.getState()` or the `store` proxy directly.

**Never subscribe an always-mounted component to a whole high-churn collection (`s => s.sessions`) or whole row (`s => s.sessions[id]`).** The store is a mutative draft, so any field change on any row hands back a new collection/row ref — with ~1s liveness heartbeats across N live sessions that ref flips constantly and re-renders you on every tick, even though `updated_at`/`last_heartbeat`/a streamed `message_count` changed nothing you show. (This pegged the inbox sidebar at ~70% idle main-thread.) Instead subscribe to a **wake signature** of just the fields you branch on — `store/wakeSig.ts`: `makeCollectionSig(project)` for a collection (the sidebar uses `sessionsWakeSig`), `rowSigExcluding(row, deny)` for one row (`useConversationMessages`). The body still reads the raw field for data; the signature only gates re-renders. Pair it with `useCoarseNow` for anything **time-driven** (a relative clock, a TTL-based reclassification) — that's not a field change, so a signature alone would freeze it.

### Derived/enriched fields are snapshots — derive them live (`lib/liveEntities`)

Convex queries return records enriched with **derived/joined** fields: `task.assignee_info` (from `assignee`), `plan.progress` (from task statuses), `plan.tasks` (embedded snapshot), `doc.display_title` (from `content`). These are **snapshots** — an optimistic store write to the underlying *raw* field (e.g. `updateTask` sets `task.assignee`) does NOT update the derived twin until the server round-trips. Binding a derived field straight off a server query is the root of "the change isn't instant" bugs.

**Default: never store-and-protect a derived object field; derive it at render** via `lib/liveEntities`:
- `resolveAssigneeInfo(assignee, fallback, teamMembers, currentUser)` — avatar/name from the live roster.
- `computePlanProgress(tasks)` — progress counts from a live task list.
- `mergeLiveTasks(snapshotTasks, storeTasks, teamMembers, currentUser)` — overlay live store tasks onto a server snapshot (e.g. `plan.tasks`), preserving server-only fields and re-deriving `assignee_info`. Memo-stable (returns the same row ref when nothing diverged).

Why not store the derived value optimistically: field-protection reconciles by `===`, so an optimistic **object** never matches the server's re-enriched object and freezes forever. Why not auto-derive in `syncTable`: a `config.transform` bypasses the no-change early-return and re-pushes the whole collection on every no-op sync (jank). String-valued derived fields (e.g. `display_title`) are the exception — they reconcile cleanly, so deriving them on an optimistic write is fine.

### List rows are thin; heavy fields live in detail collections (`lib/detailRows`)

A list row holds what a list draws. The fields only an opened object draws live in a detail collection keyed by the same id, which holds a row only for what a surface opened: `docs` and `docDetails`, `tasks` and `taskComments` (a task's comment thread), `pullRequests` and `pullRequestDetails` (files with their patches, commits, checks). On one account those two fields were 43% of every window's store.

- **A `tasks` row never has `comments`, and a `pullRequests` row never has `files`, `commits` or `checks`.** The task lists (`webList`, `webListPaginated`) send only `comment_count`, and `webGetByIds` sends the thread, which the sync log refetches when a comment moves the row's `last_comment_at`; pull request rows carry their detail on every push. `syncTable` and `syncRecord` take a detail off on the way in (`DETAIL_SPLITS` in `store/inboxStore.ts`) and use it to refresh a detail row the store already holds. Read a thread with `useTaskComments(taskId)`, and a pull request with `usePullRequest` (the row with its detail laid on) or `usePullRequestDetail(id)`.
- **The surface that shows the detail feeds it:** `useSyncTaskDetail` (a task's page or inline thread), `useSyncTaskThreads` (a list that reads many threads at once, as the line does for its problems' notes), `useSyncPullRequest` (the PR page) and `useSyncPullRequestDetail` (an expanded card; `components/pr/PullRequestFiles` mounts it). A new surface that needs the detail mounts one of these; it never puts the field back on the list row.
- **A detail collection is capped while the window lives, not only at boot** (`DETAIL_ROW_CAPS`; the store evicts the least recently opened row past the cap on every insert). A mounted reader pins its row (`useTaskComments`, `usePullRequestDetail`, `useSyncTaskThreads`), and a pinned row is never evicted. Read a detail through those hooks so what is on screen stays held; a raw read of the collection is not pinned and can lose its row.
- **A new heavy field joins a detail collection, not a list row.** `bun perf/detailRowsSize.ts` (from `packages/web`) prints what the two lists weigh at a real account's size.

### Dev console access

Every build, dev and prod, exposes the store as `window.__inboxStore` (end of `store/inboxStore.ts`). Use it from the browser console (or `cast browser eval` when verifying) to inspect state or drive flows that have no URL of their own — e.g. fire an in-app deep-link to a message:

```js
__inboxStore.getState().sessions            // inspect
__inboxStore.getState().requestNavigate("<session key>", { scrollToMessageId: "<message _id>" })
__navLog()                                  // audit trail of every view change (and blocked attempts)
```

Raw `setState` writes to `currentSessionId`/`pendingNavigateId` are reverted by the view-motion guard (`store/viewNav.ts`): every change of the visible conversation must declare a source, and machine-initiated sources can't move the view mid-session. If a "random session jump" is ever reported, read `__navLog()` first — it names the writer.

## Typing budget

Typing in the composer stays as cheap as typing in a bare text field, with the
cache a busy account holds (thousands of sessions). `packages/web/scripts/typing-guard.sh`
holds the budget and runs before every ship that touches web, shared or platform
code (`.codecast/workspace.toml`) and in CI: a keystroke into a box with text
commits React once, writes nothing to the store, changes nothing in the DOM
tree and reads no layout. React rewrites a controlled textarea's text node on
every change, and on a page of `:has()` rules that re-styles the page (60 ms a
key on a long transcript), so a typing box takes its ref from
`useHeldTextareaRef` (`lib/holdTextareaTextNode.ts`). No store subscription
compares a long string (a wake signature is a digest: `makeCollectionSig`,
never the rows spelled out); a write nothing reads
re-renders nothing; list rows run no infinite animation (one pulsing dot per
running agent re-layers the page every frame); transcript rows are not
compositor layers; a typed key that matches no shortcut never queries the DOM.
Background bulk work (a coalesced inbox apply, a coarse clock tick) waits for a
pause in typing through `lib/inputQuiet.ts`. When the guard fails, fix the cost
it names; never loosen the budget to get past it.

## React Compiler (web)

The web build runs React Compiler over an explicit list of files, `REACT_COMPILER_SOURCES` in `packages/web/plugins/reactCompiler.ts`, and over nothing else. `REACT_COMPILER=0` turns it off for a build or a dev server. Mobile's Metro build does not run it, so a listed file must stay correct uncompiled.

A compiled component keeps whatever it computed from the same props, state, context and hook results. A read of anything else while rendering is kept too, and the value on screen stops changing: `formatRelativeTime(ts)` and every helper that calls `Date.now()` itself, a helper that calls `getState()` or reads the `store` proxy, `localStorage`, a module-level table that fills in later. The same read behind a function a hook hands back is kept as well: a hook whose callback never changes and calls `Date.now()` when called froze every compiled row's "just now", so a hook reads the instant in its own body and makes the callback from it (`useRelativeTime` in `lib/conversationFormat.tsx`). In a listed file, take such a value from a hook and pass it in (`relativeSeen(ts, now)` with `now` from `useNowWhen`), or put `"use no memo"; // <the read, and what would freeze>` first in the component. A direct `useInboxStore.getState()` in render makes the compiler skip the whole component, which is safe and silent.

- `bun packages/web/scripts/react-compiler-report.ts` lists what compiled, what the compiler left as written and why, and every such read, followed through helpers and through the functions hooks hand back. It also lists each prop called while rendering, which it cannot follow: read those by hand. It must exit 0 for the list. Run it on a candidate (`bun packages/web/scripts/react-compiler-report.ts components/inbox/`) before adding it.
- `REACT_COMPILER=1 bun test <file>` and `REACT_COMPILER=1 packages/web/scripts/perf-budgets.sh` run the listed files compiled; plain `bun test` never does.
- Add a file only with a measured reason: `bun perf/compilerAB.ts --workload <case>` compares on against off (`packages/web/perf/README.md` has the numbers the current list was chosen on). The compiler speeds up re-renders where most of the page is unchanged, such as a message arriving; it does nothing for a conversation switch.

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
