# Codecast's principles

How work on codecast is judged, beyond the shared principles in docs/principles.md (ids `PR-<area>-<n>`), which apply here as well and are not repeated. This file holds what is codecast's own: principles whose evidence comes almost entirely from codecast sessions, and the codecast form of a shared principle where codecast's steering names something concrete in this codebase. Each carries a stable id (`CC-<area>-<n>`) so a plan, a review or a card can cite it.

Codecast is a local-first product used all day by the people who build it, across web, desktop, mobile and the CLI, with many agent sessions working in one checkout at once. Most of what follows comes from those facts: a lag, a lost message or a flicker is felt immediately, and a mistake in shared infrastructure reaches every session and every client at once.

The evidence line gives the corrections and sessions the principle was asked for in, and names the section of CLAUDE.md where the team recorded the rule, when there is one. A shared principle a codecast form extends is named in brackets.

## Store and data

### CC-store-1 Every fact has one home, and the surface paints from the store

Server data a surface renders lives in the store, and the surface reads the store; a live query only feeds it. A populated cache is the ordinary first paint, so a skeleton is honest only for a genuinely cold cache. Each field, membership or count is written in exactly one place, and every other view derives it at read time through a selector, never through a second writable copy kept in step. Derived or joined fields from the server (an assignee's avatar, a plan's progress) are re-derived live from their raw fields rather than stored optimistically. A new synced collection is one registration that everything else derives from.

Why: copies drift the moment two feeders or two readers disagree about which one is current, and each drift then needs its own reconciler. A surface that waits on the network when the answer is already local feels slow in a product built to feel instant.

Evidence: 20 corrections across 20 sessions [PR-code-1]: codecast/6faa44cb, codecast/jx74z5d, codecast/c26c9845, codecast/jx75vha, vello/d4dab4d0, codecast/b795b31f, codecast/2f965f0d, codecast/ca8c862a, codecast/116ee3ec, codecast/62a49be8, codecast/7d29c234, codecast/733dcc00, codecast/f631eb0e, codecast/a59be96d, codecast/f923f784, codecast/ce8e5c04, codecast/65510658, codecast/bbb99905, codecast/9b78f630, codecast/073f2233. Recorded in CLAUDE.md (Store: Local-first is the law).

### CC-store-2 What a person does shows at once and is never lost

Every user action renders from the local store synchronously: the optimistic write happens in the action's draft and a side effect carries it to the server, and a create writes a stub row that the server's row supersedes. The store already provides this, so a feature adds no parallel optimistic state, timers or hand-written pending locks. What a person sends or starts (a message, an upload, a call they joined) keeps its true order, finishes in the background if still pending, and can never be lost, duplicated or silently dropped; model the state so those outcomes cannot be represented.

Why: losing or scrambling what a person did destroys trust faster than any other bug, and a second optimism layer beside the store's is where the losses came from.

Evidence: 15 corrections across 13 sessions: codecast/c7f5f0a6, codecast/949849b2, codecast/4a588d0d, codecast/6026b7e4, codecast/2907ac83, codecast/3d59bf6c, codecast/6d17a0fa, codecast/638ee419, codecast/jx7c3x7, codecast/be5f2068, codecast/d9511a43, codecast/0853ea59, codecast/ea723145. Recorded in CLAUDE.md (Store).

### CC-store-3 Workspace is access, team_id is routing

Two fields answer two questions and are never read for each other. `workspace` decides who may read a row; `team_id` decides whose inbox, feed and notifications it flows to and grants nothing. Personal is a positive value, an unresolved viewer matches nothing, and reads may default while writes name their workspace explicitly. Reads, visibility writes, enumeration and team switches go through the existing chokepoints, so the rule is enforced where every path passes.

Why: conflating the two leaked private rows into team views and made the personal workspace unreachable, a class of bug that one field per question removes.

Evidence [PR-code-1, PR-product-6]: 2 corrections across 1 session: codecast/219bd4c6; recorded in CLAUDE.md (Workspace access vs routing).

## Code

### CC-code-1 Self-healing systems, visible failure

When a result keeps needing manual intervention or a workaround, change the system so it produces that result on its own. The daemon, the browser bridge, sync and the other tools people depend on recover by themselves from conditions already known, and detect stuck states and report them. When something does fail, the UI says so plainly, stays up long enough to read, and puts the recovery action next to the message. Long operations show progress and end with a clear result. A flow that cannot finish without the user becomes a guided step in the product, not an instruction in the docs.

Why: manual one-offs, silent spinners and fragile daemons push ongoing work and support back onto the owner.

Evidence: 56 corrections across 49 sessions [PR-code-2]: codecast/446fdf0b, codecast/64995d35, codecast/9bb93b3f, codecast/fa0d609c, codecast/a13c6b2d, codecast/bc05fcae, codecast/906a0808, codecast/c760787a, codecast/1861a847, codecast/738de269, codecast/6d66a45e, codecast/0f33215d, codecast/204dc98c, codecast/c8c6771d, codecast/616fbff1, codecast/jx7162g, codecast/jx79098, codecast/jx7e9av, codecast/b7e8002b, codecast/jx73zke, codecast/c3f8856c, codecast/91cd1654, union-mobile-outreach/281e2ac7, bookmark/67e9d943, aurora/fc51b6ab, codecast/e6d9c003, codecast/0c1345c3, codecast/c35bef55, codecast/6fee4a65, codecast/ad386d76, codecast/ca17cd9c, codecast/a52e0a86, codecast/bb01e8f8, codecast/27e92264, codecast/d1c54572, codecast/8c983e64, codecast/262eb4b2, codecast/2de89e01, codecast/184842c5, codecast/ace992a7, codecast/90b055ca, codecast/75ad7b70, codecast/8c5048dc, codecast/c9d6048e, codecast/fb8238be, codecast/fc1d4250, codecast/f0a880ee, codecast/7b16546f, codecast/9f10f68d.

### CC-code-2 Cut load at its source

Many sessions share one machine, so work that contends for it is shared or batched at its source rather than rationed. Typecheck through `cast check`, which queues the machine's checks and rechecks only what changed, never a fresh `tsc`; run the test files a change touches, and keep whole-suite runs rare. One window per origin syncs and the rest replicate. An always-mounted component subscribes to a signature of the fields it shows, not to a whole high-churn collection.

Why: a copy of the same work per session put the machine into swap and stalled everything on it, and gates that ration duplicated work keep the waste while adding a new way to fail.

Evidence: 4 corrections across 4 sessions: codecast/6d66a45e, codecast/1adfe699, codecast/1b910ce2, codecast/2488bb2c. Recorded in CLAUDE.md (Typechecking) and packages/web/store/AGENTS.md (One window syncs; Reading state in components).

### CC-code-3 Machines and accounts are one pool the product keeps in order

Treat the machines and accounts that work runs on as one pool, and make keeping it in order the product's job. The pool grows as work needs it and rests what stands idle. Every machine and account carries a clear name and purpose from the start, without anyone having to write them. Any machine in the pool can use any account in it, and work starts only where there is room and an account that can serve it. When an account runs out or is refused, or a machine freezes, the work carries on elsewhere in the pool and the product recovers or replaces what failed.

A person is asked only for what the pool cannot get itself, such as a new sign-in, or a yes to spend money or share an account. A request for another account shows how much of each existing one is used, so they can see why it is needed. Growth within a limit they already set needs no second approval, and a machine or account they reserved stays reserved.

Why: choosing machines, moving work off a spent account and working out which machine is which are chores that grow with every machine and account added, and work stands still until someone notices and does them.

Evidence: 7 corrections across 7 sessions: codecast/2007da56, codecast/8a7bf327, codecast/8ae340d9, codecast/96ebfc29, codecast/398d6927, codecast/9ef14707, codecast/d40e2f43.

## Shipping

### CC-ship-1 The backend ships before the client that calls it

Convex ships only when `packages/convex/deploy.sh` runs, and web ships on every push, so a commit that adds a function and the code calling it deploys convex first, from a tree that contains origin/main, and merges after. Ship's Merge does this for every change it lands, deploying from the change rebased onto origin/main; a line run's own merge refuses a change a before-merge step covers and sends it to the change flow, and a change pushed or merged by hand runs deploy.sh first by hand. Never deploy from a tree behind origin/main, by any other route, because a deploy is a whole-tree snapshot that deletes what it lacks. A query that only enriches a surface tolerates a missing function, and code that reaches mobile works on binaries built before a native module it uses was added.

Why: every gap between the two clocks took a live surface down: deploys from stale trees deleted production functions three times in one day, and a client asking for a function prod lacked took out the whole conversation header.

Evidence [PR-product-4, PR-code-5]: 9 corrections across 8 sessions, 7 of them codecast: codecast/52d95fcf, codecast/81fa353e, codecast/19bfa707, codecast/e7b2cf97, codecast/1582c431, codecast/6faa44cb, codecast/71261eae. Recorded in CLAUDE.md (Convex deploys; Mobile bundle and native modules).

### CC-ship-2 Process weight matches the work

Work happens in the main checkout, with no branch, pull request or worktree unless someone asks for one: Ship cuts the change's branch and pull request itself, and a change is done when Ship has it live. Agents decide how much ceremony a change needs: track only what benefits from tracking, extend an existing task instead of filing a duplicate, and when a gate or rule has no clear origin or purpose, find out why it exists and propose removing it rather than obeying it out of habit. Other sessions' uncommitted work in the tree is theirs: read it before editing a shared file and never revert it.

Why: mandatory overhead on every task and inherited gates slowed the owner's main-branch workflow and buried the board in noise.

Evidence: 15 corrections across 12 sessions: codecast/b8189b1a, codecast/e277f266, codecast/30f7f14e, codecast/af185144, codecast/26a56b6e, codecast/jx7b0e1, codecast/jx780bb, codecast/5ae87b50, codecast/c99d7064, codecast/bcbabf5f, codecast/054090d4, codecast/8aa11623. Recorded in CLAUDE.md (Working directory; Git history).

### CC-ship-3 Finish the work instead of filing it

Work ends with what was asked done, not with a list of tasks for later. Do the follow-up that fits within the work you were given, and name the rest as suggested next steps in the reply, so the person decides what is worth pursuing. Bugs and follow-ups found along the way become tasks only when someone asks for them, and no prompt or snippet an agent writes tells other agents to end by filing what remains.

Why: a board filled with self-filed leftovers buries the work people actually chose, and an agent that files instead of finishing has handed its work back to the person it was meant to relieve.

Evidence [PR-process-2]: 2 corrections across 2 sessions: codecast/b3223646, codecast/23132c02. Recorded in the global agent instructions (Tasks & Plans: Finishing files nothing).

### CC-ship-4 A finished change goes out at once

A change starts its run (`cast flow run`) the moment it is finished, and the target is to be live in under 15 minutes from that start. Only four things may stop it: CI and checks in code, the flow's one independent review, a yes that a written rule reserves for a person, and a production pause that a person ordered or a rollback brought. No role, lead or session approves it, gives it a landing time, a slot or a day, or holds it back so that several go out together; the landing line in code is the only queue. A wait that an agent introduced has no force wherever it is written, a saved note included, so start the change and take the wait out of the note, or the next session reads it there as a rule. When the path to live is slow or stuck, fix the path for every change on it, and leave the checks and the review whole.

Why: agents kept adding approvals, slots and release dates nobody had asked for, each one reasonable alone, and together they held back finished work until the owner found and undid them by hand.

Evidence [PR-process-9]: 12 corrections across 10 sessions: codecast/8ed826d8, codecast/f25f0818, codecast/fa447c63, codecast/4244c6a7, codecast/d6d174cc, codecast/9ef14707, codecast/2007da56, codecast/1c6f8744, codecast/8a3c9f48, codecast/4119dfe8. Recorded in CLAUDE.md (Shipping).

## Verification

### CC-verify-1 Carry over what already worked

Before changing or rebuilding something, list everything the current version does and does well, and carry all of it over. Test the paths and fallbacks that already work both before and after the change, such as the relay path behind a new direct one.

Why: redesigns silently dropped features the owner relied on, and a broken tool that used to work is a release blocker.

Evidence: 20 corrections across 17 sessions [PR-verify-2]: codecast/c26c9845, codecast/4b84ce1d, codecast/jx7evm9, codecast/91cd1654, codecast/a9c89211, codecast/0f83ee96, codecast/1ee27c51, codecast/378a9c20, codecast/fb8e21ef, codecast/c6f40e40, codecast/3f51d2f8, codecast/fa8d6b6a, codecast/581cec6f, codecast/b6184991, codecast/a46aab69, codecast/98bc695f, codecast/a9cc57a7.

### CC-verify-2 A prompt change is proven on frozen moments

A change to a prod prompt is shown on real codecast moments before and after: freeze the moments that matter, take a baseline, change the prompt, and run `./evals check` until the verdict separates. A win needs `separated: better`; a handful of draws decides nothing, and gates fail on a single sample. Every headless model run, whether a dry run, a grade or a rehearsal, goes through `packages/cli/scripts/prompt-dry-run.ts`, the only harness that keeps the run out of the owner's inbox. Real content never enters git; only synthetic fixtures do.

Why: score-only comparisons on a few synthetic draws passed while real behavior regressed, and bare headless runs leaked into the founder's inbox on four separate days.

Evidence [PR-prompt-1]: codecast/fb8e21ef, codecast/jx7a1d6, codecast/jx79ea6. Recorded in CLAUDE.md (Prompt evals; Prompt dry runs).

### CC-verify-3 Done is observed where it lands

A green `cast check` or a passing test shows that code runs, not that the feature works. Client behavior is checked in the owner's own Chrome through `cast browser`, with screenshots in the thread; backend changes and anything that touches other sessions' work get an end-to-end run; something is deployed or attached only once it has been seen there. Scale the depth of checking to the risk: copy and small visual changes need a read and a typecheck, not a browser session.

Why: the owner caught done claims that rested on scores and typechecks while the real outcome was absent.

Evidence [PR-verify-2]: codecast/e2738e6f, codecast/790a2342, codecast/6daad809, codecast/0d9ef32a, codecast/888615d7, codecast/755cd934, codecast/581cec6f, codecast/a8b245ca, codecast/725d13c6, codecast/d705a0c6, codecast/ebce6af8, codecast/0e3c08b1, codecast/b75f8546, codecast/67aaee4b, codecast/82008f00, codecast/7865e28e, codecast/45f858c2, codecast/ae2b94e4.

## Design

### CC-design-1 Clear feedback, stable layout

Interactions never leave the user guessing or surprise them. Every action gets immediate, visible feedback. The layout holds still: opening, hovering, expanding or a status update never shifts content, moves the window or scrolls the reader. Primary actions are easy to find and look the same everywhere they appear. Overlays close in an obvious way. Selection and drop targets are impossible to miss, and controls keep strong contrast and generous hit areas. The app changes the visible conversation, surface or route only when the user asks, and standard OS keys work as expected. Walk through every state and transition before building.

Why: hidden actions, jumping layouts, silent states and unexpected view switches made features feel broken even when they worked.

Evidence: 58 corrections across 48 sessions: codecast/5cd65a63, codecast/8a5da82a, codecast/356f3371, codecast/2622f9a4, codecast/f388ef97, codecast/d78076a5, codecast/7603dece, codecast/bae26244, codecast/357dc99a, codecast/d0e1b2a5, codecast/d1b0172a, codecast/fcfb7767, codecast/6b76b81e, codecast/57e10167, codecast/3d3a114d, codecast/ba3755d7, codecast/23b202ab, codecast/26856fb1, codecast/377c6024, codecast/9924c5e6, codecast/03d88c38, codecast/2912b750, union-mobile/96cc4996, union-mobile-outreach/afd41522, codecast/904f00f7, codecast/81cae024, codecast/9e5d1eb5, codecast/665f4c2a, codecast/ca4d8feb, codecast/edddcb88, codecast/8d8ff33a, codecast/0cc88547, codecast/422f463a, codecast/f241b445, codecast/ff004dc3, codecast/3353b41a, codecast/6b3bfe46, codecast/4a6c2b32, codecast/64bc358e, codecast/87dd1a90, codecast/51985f9d, codecast/03778d17, codecast/30ec3f89, codecast/efba3465, codecast/4d298911, codecast/3e224db6, codecast/563b5f06, codecast/0e3c08b1.

### CC-design-2 One scroller, content first

Each view has one scroll, the page's own: no scroll panes nested inside it and no frames inside frames, so containers grow to fit their content. Chrome earns its space: empty panels stay closed, secondary helpers fold away, rare actions get small controls, and on a narrow screen a side panel becomes a full-screen view with a way back.

Why: nested scrolls and permanent chrome fight the browser and waste the space the content needs.

Evidence: 22 corrections across 19 sessions: codecast/7e53831c, codecast/743fc3d3, codecast/72d440bf, codecast/e264cab9, codecast/619d3d49, codecast/52563eab, codecast/05bc9938, codecast/jx77j0w, codecast/jx73063, codecast/jx74ybv, codecast/db1f2407, codecast/1fe7e745, codecast/a5d9cd23, codecast/56a4bba2, codecast/23b202ab, codecast/db2088f5, codecast/f3a3d81e, codecast/d9e1ce6c, codecast/38109b53.

### CC-design-3 One design language on every platform

Codecast speaks one visual language: JetBrains Mono everywhere, mobile included through the Themed text components; colors from the `--sol-*` tokens, so a theme reaches every surface; keyboard keys rendered as `<KeyCap>` with the platform's modifier name, never as bare glyphs in the surrounding text. Color carries meaning, and everyday components get the same polish as the showcase surfaces. An object looks the same and opens the same page wherever it is referenced.

Why: too many font styles, weights and loud colors made surfaces read as uncohesive, and each surface that bypassed the shared fonts, tokens or components needed its own fix.

Evidence [PR-design-2, PR-design-4]: 29 of the 41 sessions behind PR-design-2 and 20 of the 26 behind PR-design-4 are codecast's, among them codecast/357dc99a, codecast/377c6024, codecast/c26c9845, codecast/be5f2068, codecast/58d03e78, codecast/9a39ebc7, codecast/0cc88547, codecast/2c03068a, codecast/04126458, codecast/1701d953. Recorded in CLAUDE.md (UI conventions).

### CC-design-4 Acting on an item takes you to it and keeps your way back

When a person acts on something from one surface (replies from a decision card, opens a notification, picks a search result, steps through a queue), the app opens that thing where it lives, selected and painted from the store at once, and keeps a plain way back to where they were. A step through many items stays beside the conversation it came from rather than dropping the person into a separate list with no return.

Why: an action that makes its item vanish, leaves the old selection in place or strands the person in another view reads as broken, and they stop trusting that acting from a card or alert lands anywhere useful.

Evidence [CC-design-1, CC-store-1]: 11 corrections across 11 sessions: codecast/55c400b3, codecast/7d29c234, codecast/76fe128d, codecast/39df5298, codecast/8e5223fc, codecast/8561dae2, codecast/c96a9c00, codecast/1f3d41ae, codecast/88643666, codecast/3908e2bc, codecast/dfcace80.

### CC-design-5 Every question takes a free answer, shown first

Wherever the product asks a person something, the most visible way to respond is to answer in their own words or to open the session behind the question. The offered options are shortcuts beside that, on every surface that draws the question: a box to type in is open before anyone clicks and comes ahead of the options, words typed there hold the other options until they are sent or cleared, and a question that cannot take words (a permission prompt, a terminal dialog, a run's gate with no Revise) leads with a button that opens the session. A card has one such box: where it has a Revise, that box is the Revise note, and Revise sends what is typed there.

Why: options an agent wrote rarely hold the answer a person has in mind, and a free answer hidden behind a link or a Revise press makes them pick a near miss or give up on the card.

Evidence: 3 corrections across 3 sessions: codecast/b2a3d34d, codecast/7f1330b9, codecast/3904ca65.

## Product

### CC-product-1 Defaults just work

Defaults make a feature work the first time and never lose what the user already gave it. Start from the choices and setup they already made (the last microphone and camera, the open repo and team), keep anything they typed as a draft until they throw it away, keep every client current without asking them to update, and do not assume one account per service. When something they pointed at no longer exists, say so and offer a way to recover.

Why: a feature that fails quietly or forgets the user's state looks broken, even when the code behind it is correct.

Evidence: 13 corrections across 12 sessions: codecast/5cd65a63, codecast/c64919c4, codecast/106d22b7, codecast/f8e404e4, codecast/c8c6771d, codecast/36878dea, -Users-ashot/b22e7a56, codecast/2ec12812, codecast/c91f47c0, codecast/ec16e62c, codecast/b3c70aa8, codecast/40012324.

### CC-product-2 A message reaches the people it is for, once, and gets noticed

Every message and notification goes to exactly the audience it was addressed to, in the channel the sender chose: a message to one person stays one to one unless the sender chose a group. It arrives once, carries its real author, and reads well on the surface that shows it. It gets the recipient's attention where they are, including when its thread is closed or they are on a call, and clicking it opens the thread. A badge or alert counts only what is waiting on that person, and it clears the moment they have seen it; runs they did not address to themselves, such as an agent's work or a recurring trigger, do not ring for them. A person can turn notifications off for any thread.

Why: a message that lands in the wrong room, arrives twice, names the wrong author or arrives silently makes people miss what matters, and then stop trusting the channel at all. An alert that never clears, or rings for work that was never theirs, teaches them to ignore every alert.

Evidence: 34 corrections across 30 sessions: codecast/0f1ec09f, codecast/10f5a1df, codecast/148dc33b, codecast/44076792, codecast/6079b35f, codecast/8644250c, codecast/3dd04819, codecast/6f46e420, codecast/f53fa6df, codecast/3bf087ae, codecast/2e154d8a, codecast/1a972efd, codecast/24470faa, codecast/f9fc999c, codecast/09594a71, codecast/63452593, codecast/bd06ec0e, codecast/57c83dab, codecast/c8381c08, codecast/9547fac0, codecast/eb4f2e4c, codecast/2e72a830, codecast/ae1cca4f, codecast/7da2df3f, codecast/657bcf6b, codecast/792a92da, codecast/c8e270fa, codecast/5e81ccfb, codecast/e76c0017, codecast/906739bf.

## Agents

### CC-agents-1 Inbox only for real asks

Keep the human's attention for what only they can do. Work an agent delegates or schedules (workers, reviewers, trigger runs, test runs) nests under the session that owns it, a body of work reaches the human as one head thread, and only an item that waits on their decision or action enters their inbox or decision stack. Wake an old or killed session only when it still owns work that must change, since a wake reloads its whole context, and report state honestly: dormant when waiting on an automatic wake, needs-input only when a person must act.

Why: every row in the needs-input queue costs attention, and inbox noise and needless wakes buried the few asks that mattered and wasted tokens.

Evidence: 48 corrections across 39 sessions: codecast/75340f90, codecast/eb7cdbed, codecast/ac950a1e, codecast/2622f9a4, codecast/b8189b1a, codecast/fb8e21ef, codecast/jx7csbd, codecast/jx76e8h, codecast/jx7bs90, codecast/jx7as3d, codecast/700edf11, codecast/jx7er8q, codecast/7064c786, codecast/c397f70d, codecast/ab9f99a3, codecast/jx72nyf, codecast/jx7ey9r, union-mobile/bb47b784, -Users-ashot-src/c71b7cc8, -Users-ashot-src/421e971d, union-mobile-outreach-backend/d98a708c, codecast/10c015f6, codecast/378a9c20, codecast/88b135ad, codecast/32ae8b13, codecast/0f3d4676, codecast/7bf7bf94, codecast/f596c8b0, codecast/e6536ab5, codecast/4a7919d2, codecast/abe1ff02, codecast/c97da9d2, codecast/66f03e62, codecast/35ee3cae, codecast/1ff45808, codecast/d39fd226, codecast/5366d46b, codecast/81d60a67, codecast/3560d5fa.

### CC-agents-2 A decision card carries its own context

Before a direction that is costly to undo (a schema, a protocol, a migration), trace how the whole loop would work and queue the choice with `cast decide` rather than building on a guess. The card is the whole message: what the thing is, what the system does today, what each option costs, your recommendation and why, and exactly what you need, in plain words someone who never opened the session can act on. Check what the system already does before asking, and withdraw a card the work has moved past.

Why: cards with bare ids and buried asks could not be decided without opening the session, which defeats the queue, and directions nobody examined wasted the build.

Evidence [PR-agents-3]: codecast/894d8984, codecast/a5d62c59, codecast/30f7f14e, codecast/fb8e21ef, codecast/jx7fk24, codecast/7f143785, codecast/717f2b8e, codecast/378a9c20, codecast/45e09d37, codecast/aded396f, codecast/d4517ec3, codecast/84ba71e9, codecast/13a8a115, codecast/4ef5e6aa, codecast/cc3323ac, codecast/34712397, codecast/2f3dc8ff, codecast/ff821044, codecast/34f45474.

### CC-agents-3 Strongest model decides, briefed in full

Give the work that decides quality, the hard judgment calls and the core build, to the strongest model available, and keep the orchestrator for coordination. Brief every worker in full: the quality bar and every constraint the human set, including tools or paths they ruled out. A worker only knows what its brief says, so anything left out is something it may redo or contradict.

Why: decisions made by a weaker model or an under-briefed worker cost rework.

Evidence: 6 corrections across 5 sessions: codecast/fb8e21ef, codecast/jx7csbd, codecast/6ed7379d, codecast/jx72xk0, aurora/fc51b6ab.

### CC-agents-4 Recurring work earns its cadence

Recurring agent work lives in triggers, never in a hidden loop, so a person can see when it runs, why, and change it. A standing duty runs as a fresh spawned session with a precheck that spends nothing when nothing changed. Each run judges whether it still earns its cadence and stops, slows down or folds into a sibling when it does not. Standing automations get pruned periodically and run on the cheapest model that does the job.

Why: hidden, stale or overlapping loops wasted capacity and attention; one cleanup found 51 triggers.

Evidence: 6 corrections across 6 sessions: codecast/d2892238, codecast/jx75tcn, codecast/jx7csbd, codecast/fb8e21ef, codecast/ffa3b13c, -Users-ashot-src/c71b7cc8.

### CC-agents-5 Agent runs spend quota before money

Agent sessions, evals, judges and trial runs use the owner's subscription logins by default, so they cost quota rather than money. A metered API key is for what a subscription cannot serve, and only billed spend counts as money: budgets, caps and cost reports keep dollars and quota apart, and a question about spending names the dollars that would actually be billed.

Why: runs routed to metered keys turned covered work into bills, and caps that added quota to dollars stopped runs that cost nothing and asked the owner to approve spend that need not exist.

Evidence: 4 corrections across 2 sessions: codecast/378a9c20, codecast/1f6146fa.

### CC-agents-6 The team's own roles and agents run open by default

Roles, leads and agent sessions start work, spend and admit runs freely unless a person turned a limit on. A cap, budget, approval gate or concurrency ceiling is an option a team can choose, shipped off for new and existing roles alike, and when one is on it states what it protects. Volume the owner asked for is limited only by what the machines can actually carry, never by a count of unanswered asks or a rule nobody chose.

Why: limits added by default stalled the work the owner had just asked for, and every one of them had to be found, explained and removed by hand before anything moved.

Evidence: 6 corrections across 5 sessions [PR-product-2]: codecast/193c74c3, codecast/be3269af, codecast/92d5aeac, codecast/fb8e21ef, codecast/378a9c20. Union holds the same rule for access as UN-process-4.

### CC-agents-7 Agents speak up and show their work

An agent with something a person in front of it needs says it without waiting to be asked: in a call, a thread or a lead's conversation, it offers what the code and the team's record show about what is being discussed, and when a page, chart or table would make the point faster than prose, it makes one and puts it inline. Holding back to save context or to avoid interrupting is the wrong default when someone is present and the content bears on their work. CC-agents-1 decides what enters a person's inbox; it is not a reason to stay quiet with someone already in the conversation.

Why: agents that stayed silent or described instead of showing left the people they were meant to help without the answer that was one message away.

Evidence: 4 corrections across 4 sessions: codecast/b986aae9, codecast/fb8e21ef, codecast/f3a3d81e, codecast/98f0e645. The same ask about huddle agents a week earlier is ct-70894.

### CC-agents-8 An explanation names the session behind it

When an agent explains why something looks or behaves the way it does, or what changed it, it names the session that made the change and the message or decision where that was settled, linked by short id, after tracing it through `cast blame`, the commit's session trailer or `cast search`. A cause given without its source leaves the person unable to read the reasoning, ask that session, or judge whether the change was meant.

Why: people kept following an agent's account of a change with a request to find the session that made it, which the agent could have traced itself.

Evidence: 13 corrections across 12 sessions: codecast/98a27e2c, codecast/b6184991, codecast/d2c99128, codecast/83744b5e, codecast/0862a687, codecast/872256e7, codecast/10f22bde, codecast/341235d4, codecast/1128c72e, codecast/76ca9fb8, codecast/0420c933, codecast/cd1743f2.
