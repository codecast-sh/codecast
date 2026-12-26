# packages/web

Read the root `AGENTS.md` first. Before building or changing a screen read `docs/ui-conventions.md`, and before reading or writing server data read `packages/web/store/AGENTS.md`. This file covers web tests, interface languages, the render gallery, the typing budget and React Compiler.

## Tests

**Run tests the way CI does when a result surprises you.** Run a file from this directory with `bun test <file>`. CI runs `bun test --isolate --shard=N/4` (`.github/workflows/ci.yml`, job test-web), which gives every file its own global. A plain multi-file `bun test` runs every file in one process, so `mock.module` replacements and a jsdom window on `globalThis` outlive the file that made them. When a test passes alone and fails in a suite, rerun with `--isolate`, then bisect the files that ran before it (`bun test <half of them> <target>`) and look for module-load-time environment checks before blaming the product code.

**Process-wide test setup lives in one preload.** `test-helpers/preload.ts` (wired in `bunfig.toml`) runs before every file. It stubs the tiptap sync hook, stands in for `@pierre/diffs` drawing, and points every installed copy of Radix's `react-use-layout-effect` shim at React's own `useLayoutEffect`. Radix picks the real hook or a no-op once, at first import, depending on whether `document` exists; a DOM-less store test that loaded Radix first left the no-op, and every later Portal (dialogs, the consequential review) silently never mounted. A mock many files need belongs here, not in each file.

**A module mock keeps the real exports.** Write `const real = { ...(await import("<module>")) }; mock.module("<module>", () => ({ ...real, useThing: stub }))`. A mock that returns only the hook makes any later importer of a sibling export die with `SyntaxError: Export named 'orgRolesSig' not found`, and only in a combined run. Two files that mock the same module must return the same shape and values, because the first registration wins for constants computed at import time.

**A session row a test says the server sent comes from the server's own query body.** Ownership and triage fields differ between the conversation queries (`getConversation` sends no `is_own`), and a hand-written answer passed over a Close that deleted co-owned rows. Run the body over `makeFakeDb`, as `serve` in `components/priorities/PriorityItemActions.mount.test.tsx` does.

**Leave the process as you found it.**
- Close a jsdom window with `closeDomWindow` from `test-helpers/domGlobals.ts`. A bare `window.close()` leaves a dead window installed and the next file fails inside jsdom (`idlUtils.implForWrapper(window._document)._location`).
- bun runs tests in UTC with `process.env.TZ` unset. Restore a changed TZ to `Intl.DateTimeFormat().resolvedOptions().timeZone` captured before the change; assigning `undefined` stores the string "undefined" and `delete` falls back to the machine zone. `components/ops/issuesRound9.test.ts` shows the pattern.

**IndexedDB tests reopen the cache explicitly.** Dexie copies `indexedDB` into the instance when `store/idbCache.ts` constructs its singleton and caches a failed open, usually in an earlier file. Importing `fake-indexeddb/auto` later does nothing. Call `await _reopenForTests({ indexedDB, IDBKeyRange })` (from `fake-indexeddb`) before any read or write; `store/__tests__/conversationUserMessagesCache.test.ts` is the example.

**Guard tests encode past outages; fix the code they name.** Source-level guards live in `lib/__tests__/*.guard.test.ts` and `store/__tests__/`. Two that catch failures nothing else does:
- `markdownMapCycles.guard.test.ts`: a markdown component map that reads a `const` through an import cycle throws `Cannot access 'X' before initialization` in the production bundle and holds the app on the splash. Import a const component from the module that declares it, never through a re-export.
- `fastRefreshBoundaries.guard.test.ts`: a component invoked as a plain function from another component's body runs its hooks on the wrong fiber, and Fast Refresh then crashes on a hook-order change.

**Tests run uncompiled unless asked.** The Vite build runs React Compiler over the files listed in `plugins/reactCompiler.ts`; `bun test` does not go through Vite. `REACT_COMPILER=1 bun test <file>` loads those files compiled (`test-helpers/reactCompiler.ts`, a preload that does nothing without the variable). When a test of a listed component passes plain and fails compiled, the component reads something the compiler cannot see: `bun scripts/react-compiler-report.ts` names it.

**Flow-run UI tests replay real runner reports, never hand-made node states.** Hand-written fixtures drifted into states the runner never produces (a station `running` beside its finished fix, round 1's result shown as round 2's), and every surface passed against them while real runs drew wrong. Record runs from the cli e2e (`RECORD_PERSONAL_REPORTS=1`, `scripts/record-personal-reports.ts`) and rebuild them the way the server merges reports (`lib/ship/__tests__/replayReports.ts`); `personalReplay.test.ts` is the example. Drawing rules for one flow key off an explicit mark on that flow, never off its graph's shape: a shape guess matched teams' own repo flows (Union's land.cast) that no shipped-flow comparison loads.

**Hot paths have exact-count budgets.** `scripts/perf-budgets.sh` holds what a warm conversation switch, the 5,000-session inbox and a long diff may cost (fetches, subscriptions, store writes, commits, layout reads), and `scripts/perf-bench.sh` times base against head with strobe. When a change moves a count, `perf/README.md` says how to read it and when to update it.

## Looking at a screen

**Look at a screen with `cast dev --fixture`.** It serves the web app over an invented workspace (`lib/acmeWorld`) with no account and no backend, and refuses to start if it could reach either. Use the ordinary `cast dev`, which signs in as the person, only when the change needs their real data. Where no browser can open it, say the look is not done.

## Interface languages

The interface ships in English and Simplified Chinese; a person picks one in Settings › Appearance, and it follows them to every device (`clientState.ui.locale`). Anything not yet translated shows in English.

**Wrap new copy in `t()`; the Chinese answer is optional.** In a component, `const t = useT()` (`hooks/useI18n.ts`), then wrap what a person reads: `{t("Save changes")}`, `placeholder={t("Your name")}`, `aria-label={t("Close")}`. The English sentence is the key. Wrapping is the expectation. Adding the answer is welcome and never required: a missing one shows in English and never fails CI. Translators find what is left with `bun scripts/i18n-coverage.ts --missing <dir>` (from `packages/web`), which also reports coverage by directory.

- A value goes in as a named argument: `t("Signed in as {email}", { email })`. A count takes a plural: `t("{count, plural, one {# session} other {# sessions}}", { count })`. The syntax lives in `packages/shared/i18n/message.ts`.
- **Only a fixed sentence goes through `t()`.** A name a person typed (a project, a device, a role, a plan) is rendered as it is, or passed in as an argument. Through `t()` it would be translated if it read like a sentence, and a `{word}` in it would render empty. `components/inbox/SectionHeader.tsx` shows the split: its callers translate the headings the rail always has, and pass names untouched.
- Code that runs outside a render (an event handler, a toast, a plain formatter) uses `tActive("…")` from `@codecast/shared/i18n`.
- To add an answer, put it in the domain file under `packages/shared/i18n/catalogs/zh-CN/` (`common.ts`, `settings.ts`, `navigation.ts`, `conversation.ts`, `inboxAndPalette.ts`), keyed by the exact English sentence. `bun test ./packages/shared/i18n` holds the answers that exist to their standard: each one parses, keeps its sentence's arguments, and is given by one file only.

**Time and numbers follow the locale.** `@codecast/shared/time` and `lib/conversationFormat.tsx` read the active locale. Inside `plugins/reactCompiler.ts` files, take `locale` from `useLocale()` and pass it to the locale-explicit helper (`formatRelativeTimeFor`, `relTimeShortFor`, `formatDateFullFor`), so React Compiler invalidates on language switch. Verify with `bun scripts/react-compiler-report.ts`.

**Keep English.** `app/(marketing)` (public site and docs), machine-read strings (CLI commands, palette filter keys, option values), and English search `keywords` in `SettingsModal.tsx`.

## Render gallery (every transcript rendering in one conversation)

`packages/web/lib/renderGallery.ts` is one conversation that holds a row of every kind a transcript draws: each user-row kind the classifier returns, markdown blocks and all four phone table layouts, every fence, references alone on a line, each tool family, every `cast` command card, failure banners, compaction progress, workflow events and system subtypes. Both apps draw it, so a renderer change is checked against everything at once, and web against mobile side by side.

- **Look at it.** Open any conversation, then `bun packages/web/scripts/render-gallery.ts --web` (your cast browser tab) or `--mobile [metro port]` (the app on a simulator). The rows go into the local store only and never reach the server; `--clear` removes them. On a simulator, the store shots build (`packages/mobile/store-shots/relaunch.sh`) gives a fixture conversation to load it into.
- **Keep it complete.** When a renderer learns something new (a row kind, fence, tool card, `cast` card, banner, system subtype), add its row to the gallery in the same change. `packages/web/lib/__tests__/renderGallery.test.ts` fails when the classifier, `renderFence`, the tool families, the `cast` card categories, the system subtypes either app checks, or the failure-banner kinds name something the gallery lacks; `packages/mobile/lib/markdown.test.ts` fails when its tables stop covering every phone layout. Fix the gallery, never the test.
- **Build rows with the real producers.** Use a wire format's builder (`formatSessionMessage`, `formatDecisionAnswer`, the banner prefixes, …) when one exists, so the gallery follows the format when it changes.

## Typing budget

Typing in the composer stays as cheap as typing in a bare text field, with the
cache a busy account holds (thousands of sessions). `packages/web/scripts/typing-guard.sh`
holds the budget and runs before every ship that touches web, shared or platform
code (`.codecast/workspace.toml`) and in CI: a keystroke into a box with text
commits React once, writes nothing to the store, changes nothing in the DOM
tree and reads no layout. React rewrites a controlled textarea's text node on
every change, and on a page of `:has()` rules that re-styles the page (60 ms a
key on a long transcript), so `holdTextareaTextNodes`
(`lib/holdTextareaTextNode.ts`), installed once at boot in `src/main.tsx`,
skips that write for every textarea. No store subscription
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
