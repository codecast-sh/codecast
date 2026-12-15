# packages/web

The root `CLAUDE.md` covers the store, the sync host, guard tests for registered feeds, the typing budget and the render gallery. This file adds what you need to write and debug web tests.

## Tests

**Run tests the way CI does when a result surprises you.** Run a file from this directory with `bun test <file>`. CI runs `bun test --isolate --shard=N/4` (`.github/workflows/ci.yml`, job test-web), which gives every file its own global. A plain multi-file `bun test` runs every file in one process, so `mock.module` replacements and a jsdom window on `globalThis` outlive the file that made them. When a test passes alone and fails in a suite, rerun with `--isolate`, then bisect the files that ran before it (`bun test <half of them> <target>`) and look for module-load-time environment checks before blaming the product code.

**Process-wide test setup lives in one preload.** `test-helpers/preload.ts` (wired in `bunfig.toml`) runs before every file. It stubs the tiptap sync hook, stands in for `@pierre/diffs` drawing, and points every installed copy of Radix's `react-use-layout-effect` shim at React's own `useLayoutEffect`. Radix picks the real hook or a no-op once, at first import, depending on whether `document` exists; a DOM-less store test that loaded Radix first left the no-op, and every later Portal (dialogs, the consequential review) silently never mounted. A mock many files need belongs here, not in each file.

**A module mock keeps the real exports.** Write `const real = { ...(await import("<module>")) }; mock.module("<module>", () => ({ ...real, useThing: stub }))`. A mock that returns only the hook makes any later importer of a sibling export die with `SyntaxError: Export named 'orgRolesSig' not found`, and only in a combined run. Two files that mock the same module must return the same shape and values, because the first registration wins for constants computed at import time.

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

## Interface languages

The interface ships in English and Simplified Chinese; a person picks one in Settings › Appearance, and it follows them to every device (`clientState.ui.locale`). Anything not yet translated shows in English.

**Wrap new copy in `t()`; the Chinese answer is optional.** In a component, `const t = useT()` (`hooks/useI18n.ts`), then wrap what a person reads: `{t("Save changes")}`, `placeholder={t("Your name")}`, `aria-label={t("Close")}`. The English sentence is the key. Wrapping is the expectation. Adding the answer is welcome and never required: a missing one shows in English and never fails CI. Translators find what is left with `bun scripts/i18n-coverage.ts --missing <dir>` (from `packages/web`), which also reports coverage by directory.

- A value goes in as a named argument: `t("Signed in as {email}", { email })`. A count takes a plural: `t("{count, plural, one {# session} other {# sessions}}", { count })`. The syntax lives in `packages/shared/i18n/message.ts`.
- **Only a fixed sentence goes through `t()`.** A name a person typed (a project, a device, a role, a plan) is rendered as it is, or passed in as an argument. Through `t()` it would be translated if it read like a sentence, and a `{word}` in it would render empty. `components/inbox/SectionHeader.tsx` shows the split: its callers translate the headings the rail always has, and pass names untouched.
- Code that runs outside a render (an event handler, a toast, a plain formatter) uses `tActive("…")` from `@codecast/shared/i18n`.
- To add an answer, put it in the domain file under `packages/shared/i18n/catalogs/zh-CN/` (`common.ts`, `settings.ts`, `navigation.ts`, `conversation.ts`, `inboxAndPalette.ts`), keyed by the exact English sentence. `bun test ./packages/shared/i18n` holds the answers that exist to their standard: each one parses, keeps its sentence's arguments, and is given by one file only.

**Time and numbers follow the locale.** `@codecast/shared/time` and `lib/conversationFormat.tsx` read the active locale. Inside `plugins/reactCompiler.ts` files, take `locale` from `useLocale()` and pass it to the locale-explicit helper (`formatRelativeTimeFor`, `relTimeShortFor`, `formatDateFullFor`), so React Compiler invalidates on language switch. Verify with `bun scripts/react-compiler-report.ts`.

**Keep English.** `app/(marketing)` (public site and docs), machine-read strings (CLI commands, palette filter keys, option values), and English search `keywords` in `SettingsModal.tsx`.
