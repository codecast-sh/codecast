# Web perf benches

Benchmarks of the web app's hot paths, each with two halves:

- **Counts that must be exact** (`scripts/perf-budgets.sh`, run in CI). What an action may cost, independent of machine speed: requests asked, subscriptions opened, store writes, React commits, DOM changes, forced layouts.
- **A/B timing** (`scripts/perf-bench.sh`), with [strobe](https://github.com/Hona/strobe) 0.17 at a pinned version. It compares two builds in pairs of fresh processes (A B, B A, ...), decides one primary metric per case with a confidence interval, and compares every count exactly between base and head.

Both drive `harness.tsx`: the real components mounted in jsdom over a synthetic cache, with a Convex client that answers nothing and counts what it is asked. The harness runs under plain `bun` (strobe's script host), so it uses no `mock.module` and no test preload. The diff case therefore draws with the real `@pierre/diffs` viewer.

| Case | Workload | Exact counts (budgets.ts) |
| --- | --- | --- |
| switch conversation (warm) | Two conversations of 200 cached messages, both visited, over 2,000 sessions; switch until the last answer is on screen | 0 one-shot fetches, 15 subscriptions opened, 2 store writes, 21 DOM mutation records |
| a message arrives in an open conversation | One conversation of 200 cached messages on screen, over 2,000 sessions; one more row appended through `mergeMessages` (the path a streamed answer takes) until its text is drawn | 1 store write, 0 fetches, 0 subscriptions opened |
| load an inbox of 5000 sessions | `SessionListPanel` mounting over 5,000 sessions | 51 cards drawn, 2 subscriptions, 0 fetches |
| heartbeat in an inbox of 5000 sessions | A liveness overlay payload (`applyMineLivenessPayload`) shaped like the server's: the viewer's 600 newest sessions, each with its facts and placement stamps, plus the projection envelope, all freshly decoded; only one drawn session's heartbeat moved | 0 commits, 0 DOM mutations, 0 layout reads |
| the same two, Modern style (`inbox-load-modern`, `inbox-heartbeat-modern`; budgets only) | The panel under the Modern theme context, drawing `ModernSessionCardView` and its section header | the same counts: 51 cards, 2 subscriptions; 0 commits, 0 DOM mutations, 0 layout reads |
| under the owners model (`inbox-load-owners`, `inbox-heartbeat-owners`, `inbox-owners-push`; budgets only) | Every session under the session_owners model with its owner fields and an owners read in the store, the coarse clocks (15 s and up) frozen so a run never crosses a relative-time tick, the window's owners feeder mounted and every card reporting itself on screen (the harness never settles auth, so the feeder's chunked `listOwnersFor` reads hold at skip, as the trigger feed's do; `lib/ownerChunks` and its test measure their reads); the last pushes the drawn cards' unchanged reads (`applySessionOwnersReads`) | 100 cards (the whole `GLOBAL_CARD_BUDGET`), 1 subscription; 0 commits, 0 DOM mutations, 0 layout reads; the push 0 store writes, 0 commits |
| a /priorities view press beside the inbox (`inbox-priorities-pref`; budgets only) | The Modern panel over 5,000 sessions while `clientState.ui.priorities_view` is written (Compact flipped), as a press on /priorities writes it | 1 store write (`clientState`), 0 commits, 0 DOM mutations: the panel signs `ui` without page-local prefs (`store/wakeSig` `shellUiSig`) |
| open a long diff | A 1,560-line TypeScript file with 52 changed lines, shown whole and highlighted, in a warm app, mounted at the top of a scroller a viewport (800px) tall | 2 commits, 18 DOM mutation records, 32 layout reads, 0 store writes, 150 of 1,612 rows drawn |
| a press on a long conversation (`click-blank`, `click-usermenu`; budgets only, ct-103980) | 500 cached messages beside the topbar's user menu; pointerdown, mousedown, pointerup, mouseup and click on blank transcript space (the feed itself), or on the user menu's button with the pointer already resting on it (its label tooltip open) | 0 layout reads while the pointerdown is dispatched (`pressLayoutReads`, each read named by its site); `offsetX`/`offsetY` count as layout reads, as in a browser |

| open the command palette | `PaletteHost` over a busy account's cache (2,700 sessions, 29,000 session-index rows, 52,000 tasks, 20,000 docs, 640 plans, 4,500 routines); twenty sessions beat and a task changes between opens | timed only |
| type into the command palette | "sync review" typed a key at a time into the open palette (`PALETTE_QUERY` overrides); `palette-idle` (budgets/scripts only) is the open palette while sessions beat | timed only |

| /priorities (`priorities-*`) | The real `PrioritiesPage` over 150 priorities in four workspaces (the viewer's own and three teams, each with the viewer and three teammates), 112 active and drawn, four milestones each, 300 linked sessions beside 2,000 unrelated ones, ten days of typing. The server confirms the caller and answers `priorities.list` and `priorities.history`, so the page's own feeders run and a push reaches the store through `useSyncPriorities`. Coarse clocks frozen. Workloads: load; one chip off; Group by to person; Compact on, and off again (`-compact-off`); a heartbeat on an unrelated session, on a linked one, and a message streaming into a linked one (`-stream`, budgets only); a tick of the 30 s page clock and of the 15 s inbox clock (`-clock-inbox`); a list push renaming one row; a list push changing only a mapped session's `updated_at` (`-push-unseen`); a person picked in the open Filter menu (`-filter`); Sort: Recent activity picked from the Sort menu (`-sort`); "broker fix" typed a key at a time into the search box (`-type`); `j` twice from the first priority's last milestone (`-focus`, budgets only; the page under the shortcut provider) | 6 commits and 7 subscriptions (5 of them `priorities.history`) on load, the list rendered once and every row once after its mount (the typing lands), 11,454 DOM nodes, 42 Radix poppers (one shared day card; menus and popovers mount on first use); a chip off, heartbeats and streaming render no `PriorityBlock`; Group by moves every row without mounting or re-rendering one; a clock tick commits nothing; a rename renders that one block; a push that changes nothing drawn is 1 commit of the feeder alone; Compact on and off render every block (each one's shape changes), none of their strips or milestones, and mount nothing: a drawn row keeps its milestones mounted, hidden while compact (off mounted every MilestoneRow again, ~90-110 ms of React here); a Filter pick and typing render and mount none of the rows that stay, and typing writes nothing to the store; a sort change mounts no row and renders only the viewer's 48, whose rank stops being a drag handle; a focus move renders only the two rows it left and reached, and not the helping-on strip. Counts a later wave means to tighten are marked "wave 1" in budgets.ts |

The budgets also check that a rename arriving through the feed reaches its card.

The /priorities workloads count which components rendered (`detail.rendered`, asserted for `PrioritiesView`, `PriorityBlock`, `MilestoneRow`, `DayStrip`, and for the unseen push `PrioritiesPage` and `PrioritiesFeed`) and which mounted (`detail.mounted`: a fiber new in the action, asserted for Group by and for the Radix roots on load); a component that mounts afresh is counted only in the second. They skip the walk for shadow roots before each action (the page has none, and on 11,000 nodes the walk was most of a run's CPU). They add about 30 s to the budget script on a quiet machine (several minutes under heavy load).

`bun perf/palette.ts [open|type|idle] [runs]` times the palette workloads in one process (CPU, React render, the first commit, counts); run it under `bun --cpu-prof` to profile. `PALETTE_SAMPLE=<file>` clones real rows from a JSON of `{ sessions, sessionIndex, tasks, docs, plans, agentTasks: [...] }` up to the same counts; that file holds private data, so it lives outside the repo. `PERF_COMMITS=1` logs what each commit rendered, and `PERF_HOOKS=<Component>` which of its state hooks changed.

DOM mutations are counted under the mounted tree and inside every shadow root from the moment it is attached (the harness wraps `attachShadow`). The diff viewer draws its lines in a shadow root outside React, so the diff's 18 records are its host going in plus the viewer's own draw; a redraw would add to them. A diff over 200 rows draws windowed (`components/diff/virtualizer.ts`): the harness gives that diff's scroller (`data-perf-viewport`) the viewport's height and reports each element the Virtualizer observes as on screen, as a browser's IntersectionObserver does on observe. The 32 layout reads are the windowing's own: finding the scroller and measuring it and the file's offset in it.

## What the timing measures

The primary is `cpu.work`: CPU time of the bench process during the action. That covers React, the store and the app's own code, plus jsdom's DOM work. It leaves out style, layout and paint, which jsdom does not do, so it is not the browser's main-thread time. Because jsdom's DOM operations are slower than a browser's, DOM-heavy cases are dominated by jsdom: opening the long diff costs about 6 s of CPU here and much less in Chrome. A/B differences still point the right way because both sides pay the same jsdom cost. React also runs its development build here (plain bun leaves `NODE_ENV` unset, and `act()` and `<Profiler onRender>` need the development build), so `cpu.work` includes development-only work such as owner stacks and warnings that production never pays. Page-level cases (strobe `web()` targets in a real Chromium, measuring `main.work`, layout shift and frames) would need the app to boot offline against a mocked backend, which it cannot do today.

Commits and layout reads in the switch case depend on wall time, because the transcript's interval timers (the 1 s size reconciler, the 350 ms scroll hold) tick while it settles. They are compared between base and head but not asserted.

The append case is the re-render memoization exists for: one row is new and nothing else on the page has anything new to show. Its commits (6 or 7), DOM mutation records and layout reads follow the transcript's timers like the switch's, so they are compared, not asserted.

## React Compiler

The Vite build compiles the files on the allowlist in `plugins/reactCompiler.ts`; plain bun compiles nothing. `REACT_COMPILER=1` makes the harness load those files compiled (`test-helpers/reactCompiler.ts`, the same list and options), so every command below can be run with the compiler on, and `perf/compilerAB.ts` compares the two directly:

```sh
REACT_COMPILER=1 scripts/perf-budgets.sh                  # the exact counts, compiled
bun perf/compilerAB.ts --workload append                  # on against off: CPU, React render time, every count
bun perf/compilerAB.ts --workload switch --pairs 8 --runs 6
REACT_COMPILER_SOURCES=components/inbox/ bun perf/compilerAB.ts --workload inbox-load   # a candidate, before it joins the list
```

`compilerAB.ts` runs fresh processes in pairs with the order alternating and reports the median difference with a 95% interval, for CPU (what strobe calls `cpu.work`) and for the time React spent rendering (`detail.renderMs`, the harness Profiler's `actualDuration`). Measured on 2026-11-18 with the list as it was first written, 8 pairs:

| Case | React render, off → on | CPU, off → on |
| --- | --- | --- |
| a message arrives in an open conversation | 37.9 → 32.9 ms, -13.8% (95% -8.6 to -3.7 ms) | 133.5 → 111.3 ms, -19.5% (95% -35.7 to -12.7 ms) |
| switch conversation (warm) | 42.3 → 40.8 ms, no difference (95% -5.4 to +5.7 ms) | 145.9 → 133.1 ms, no difference (95% -28.6 to +7.7 ms) |

Measured again the same day, 6 pairs, after `useRelativeTime` was changed to hand compiled rows a callback that moves with the clock: a message arriving renders in 39.6 → 34.5 ms, -12.3% (95% -5.7 to -3.4 ms); CPU 131.4 → 117.6 ms with an interval that reaches zero (-27.6 to +0.1 ms, taken at a load of 24).

The switch does not move, with this list or with every directory compiled (40.4 → 44.0 ms, no difference): a switch gives every row new content, so there is nothing for a cache to return, and the components that hold most of its render time (`ConversationView`, `MessageInput`, `MessageReviewImpl`, `UserPromptImpl`, `InboxConversation`) are ones the compiler leaves as written. `bun scripts/react-compiler-report.ts <files>` names the reason for each. Add a file to the list only after that report is clean for it and an A/B on a case that renders it shows a difference.

## Run

```sh
cd packages/web
scripts/perf-budgets.sh                                    # the exact counts, about 1.5 min
scripts/perf-bench.sh --check                              # each case once: does it still run?
scripts/perf-bench.sh                                      # origin/main vs this tree, every case
scripts/perf-bench.sh --base <ref> --filter "open a long diff"
scripts/perf-bench.sh --aa                                 # this tree on both sides: is the method sound here?
bunx @hona/strobe@0.17.0 report experiment <exp_…> --open  # the report of a run
```

`perf-bench.sh` refuses a timed run when the 1-minute load is above the CPU count, because the intervals would only widen until nothing decides. `PERF_ALLOW_BUSY=1` runs anyway, and strobe reports the load beside the verdict. A git ref base gets its own worktree with `bun install --frozen-lockfile`; strobe runs this checkout's bench folder (`perf/`: `harness.tsx`, the `/priorities` workloads in `prioritiesHarness.tsx`, `clocks.ts`) against it, so those files import only app code that exists on both sides, and each other.

## Add a case

Add a workload to `harness.tsx` (a `setup` that builds the world once and returns `run` and `reset`), a case in `web.bench.ts`, and its exact counts in `budgets.ts`. Seed the store through the producers the app uses (`syncTable`, `setMessages`): a raw `setState` skips what the first sync does at boot (view adoption, the conversations mirror), and that work then lands in the first measured run. A count is exact only if it holds in a fresh process at any machine speed. Run the budget a few times under load before you assert it, and leave counts that follow timers to the A/B comparison.
