# packages/mobile

Read the root `AGENTS.md` first. Before building a screen read `docs/ui-conventions.md`, and before reading or writing server data read `packages/web/store/AGENTS.md`: the phone uses the same store. This file covers phone screens, native modules and OTA safety, Metro's single copy of each package, the `@/` alias in shared web files, and how to test mobile code.

## Tests

**Run tests the way CI does.** From this directory, `bun test <file>` for one file and `bun test --isolate` for the suite. `components/identity/identity.test.tsx` and a few others replace `react-native` with `mock.module`, which lasts for the whole process without `--isolate`, so a plain multi-file run can fail in files that never asked for the mock.

**Keep logic testable by keeping React Native out of it.** bun cannot load `react-native` itself, so put pure decisions in a module with no React Native import and test that module directly. `lib/linkRoutes.ts` holds every URL routing decision and `lib/links.ts` holds the side that calls `expo-web-browser` and `Linking`; `lib/linkRoutes.test.ts` covers the first with no mocks. Reach for a `react-native` mock only for a component whose rendering is the point.

**A simulator check is separate from the suite.** Native behavior (gestures, keychain, links opened by the OS) only shows on a simulator; use `cast sim` as the global instructions describe, and build simulator binaries with signing allowed (root `CLAUDE.md`).

## Phone screens

**The phone app never opens a codecast web page** (Ashot, 2026-11-19). Opening one, in the in-app browser sheet or Safari, does not work for the reader: they land signed out, lose their place, or see nothing. Every codecast destination the phone can reach (a notification, a push, a pill, a search hit, a share link, a menu item) opens a native screen. When something has no phone screen, build the screen in the same change; never add `openWebPage`, `openInAppBrowser` or an "Open on the web" item as the answer. Notification and push taps both resolve through `mobileNotificationRoute` (`packages/mobile/lib/linkRoutes.ts`), which maps the web's `notificationHref` to a screen, so a new notification type gets a phone route there and a case in `lib/linkRoutes.test.ts`. The browser is only for pages that are not ours (an outside site, an OAuth sign-in) and for the reader's own explicit ask: a published page's screen carries a plain Open in browser control (`openInBrowser`, `packages/mobile/lib/links.ts`) beside its native view.

**Mobile: `Text`/`TextInput` come from `packages/mobile/components/Themed`, never from `react-native`.** The Themed wrappers are what apply JetBrains Mono app-wide (web parity) and map `fontWeight` to the correct bundled face (`constants/fonts.ts`) — a raw RN `Text` renders San Francisco, and a custom `fontFamily` + `fontWeight` pair silently falls back to the system font on iOS. Nav-level styles (`headerTitleStyle`, `tabBarLabelStyle`) can't use the wrapper: give them an explicit face from `Mono` (e.g. `Mono.semiBold`) and no `fontWeight`.

## Mobile bundle and native modules

**A JS bundle outlives the binary it was written for.** An OTA update runs new JS on binaries built before a native library was added, and a static import of such a library throws during the first JS evaluation, before expo-updates can mark the update launched: the update rolls back in silence or the app dies at boot. So a native package that is not in the frozen baseline of `packages/mobile/lib/nativeDeps.guard.test.ts` is never imported statically. Load it through `optionalNative` (`packages/mobile/lib/optionalNative.ts`) inside the function that needs it, and give every caller a path for `null`. A new native package needs a new binary build; an OTA update can ship the JS that uses it, and that JS must work without it.

**The native bundle holds one copy of every package the app names.** bun keeps a separate install of a package for each set of peers, and a second copy of a native library registers its views twice and crashes ("Tried to register two views with the same name"). `packages/mobile/metro.config.js` resolves every dependency in mobile's `package.json` from the app root, and `metro.config.test.cjs` tests each one. Add a package the bundle needs to mobile's `package.json` rather than relying on a transitive copy.

**Metro applies mobile's `@/` alias to every file it reads, shared web files included.** Inside `packages/web`, a file that mobile can reach must import by relative path: `@/lib/x` there means `packages/mobile/lib/x` on the phone, which either fails the export or binds to a different module. `packages/mobile/lib/bundleGraph.guard.test.ts` walks the native import graph the way Metro does, in seconds, and fails on an unresolvable alias, on an `@/` import in a reachable web file, and on any web route or desktop stage file that reaches the bundle.

**Build simulator binaries with signing allowed.** A simulator build carries its entitlements in a `__TEXT,__entitlements` section of the binary. A build made with `CODE_SIGNING_ALLOWED=NO` has none, every keychain call fails ("A required entitlement isn't present"), and nobody can sign in on it. Check with `otool -s __TEXT __entitlements <App>.app/<App>`.
