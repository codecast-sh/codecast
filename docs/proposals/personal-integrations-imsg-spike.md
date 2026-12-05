# Spike: can the computer helper hold Messages grants and run `imsg serve`?

Task ct-105990, plan pl-1174. Feasibility only; no product code changed.

## Answer

Yes, with conditions. The signed helper `sh.codecast.computer` can hold Full Disk Access and the Automation grant for Messages, and a child it spawns will be charged to it, the same way Averil's Electron app charges `imsg serve` to itself. Its designated requirement is identical across every release build and a fresh build, and it stays identical after adding the entitlement, the usage string and a nested imsg binary, so grants given once survive updates.

The conditions are build and lifetime changes, not platform blockers:

1. Add `NSAppleEventsUsageDescription` to the helper's Info.plist and sign it with an entitlements file carrying `com.apple.security.automation.apple-events`.
2. Ship imsg inside the bundle (for example `Contents/Helpers/imsg`), signed by the same team before the outer bundle is signed, and spawn only that fixed path. Never let the helper exec a path it is told.
3. Add a long-lived helper mode that supervises `imsg serve`. Today the helper exits two minutes after its last request, so the current `--agent` mode cannot host a service.
4. A person grants Full Disk Access by hand in System Settings (macOS has no prompt for it). Automation is prompted once, on an explicit setup action.

One thing this spike could not prove without touching TCC: that a granted helper's child actually opens `chat.db`. The mechanism is established (below), and the steps for a person to confirm it are at the end.

## 1. Build, signing, install path, launch, and requirement stability

**Build.** `buildComputerHelper` compiles the Swift package at `packages/cli/native/computer-use-macos`, writes `codecast computer.app` with a hand-written Info.plist, signs it and tars it (`packages/cli/scripts/build-with-native.ts:153-202`). Signing is `codesign --force --sign <identity> --identifier sh.codecast.computer --options runtime --timestamp` with no entitlements file and no explicit requirement (`build-with-native.ts:112-117`). The identity comes from `CODECAST_SIGN_IDENTITY`, which the release sets to `Developer ID Application: Ashot Petrosian (WRG9THCK9Q)`; the team id is pinned in `HELPER_SIGNING_TEAM` (`packages/cli/src/computer/helperApp.ts:40-47`). The tar is embedded in the CLI as a file asset (`helperPayload.ts:4-20`). Not notarized; `gradeAssessment` accepts "Unnotarized Developer ID" from this team only (`helperApp.ts:227-257`).

**Install.** The CLI extracts the tar to one fixed path, `~/.codecast/computer/codecast computer.app`, verifies the staged copy's signature and team, and swaps it in with two renames under a journal (`helperApp.ts:1-22`, `365-425`). The path never carries a version or hash, on purpose, because TCC keys grants to it.

**Launch.** On demand, never by launchd. Each `cast computer` verb materializes the helper and starts it with `--agent <socket> --token-file <path>` through `cast _disclaimed -- <helper executable>` (`packages/cli/src/computer/client.ts:98-121`). When the caller is outside the Aqua session (SSH) or `CODECAST_NO_DISCLAIM=1`, it goes through `open -n` instead (`desktopSession.ts:35-40`). The permission probe uses the same two routes (`permissions.ts:196-216`). The helper exits after 2 minutes idle (`main.swift:3616`, `SocketHandshake.swift:125`, `ComputerSnapshotCachePolicy.swift:5`).

**Requirement on the installed helper (1.1.234):**

```
designated => identifier "sh.codecast.computer" and anchor apple generic
  and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */
  and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */
  and certificate leaf[subject.OU] = WRG9THCK9Q
```

That is codesign's default requirement for a Developer ID signature: bundle id plus team, no cdhash. It does not change when the binary changes.

- `~/.codecast/computer/old/` holds 64 displaced helpers from earlier updates (1.1.124 through 1.1.234). Every one codesign could read (22) has exactly this requirement, apart from one `1.1.124-dev` ad-hoc build whose requirement is a bare cdhash. The rest are partial bundles codesign cannot read.
- A fresh build from this worktree into `$TMPDIR`, signed with the keychain's Developer ID identity, has the same requirement text and satisfies the installed helper's requirement (`codesign -v -R=<installed DR>` passes), with a different CDHash (`52a8b9bc…` against the installed `df2a466f…`).
- A variant of that build with `NSAppleEventsUsageDescription`, the apple-events entitlement and a nested `Contents/Helpers/imsg` signed as `sh.codecast.imsg` by the same team also has the same requirement, passes `codesign --verify --strict --deep`, and satisfies the installed requirement (CDHash `683a6785…`).

So a release that adds these grants is the same app to TCC as the one already installed, and Accessibility and Screen Recording grants carry over. The one way to break it is an ad-hoc or foreign-team build, which `inspectSignature` already refuses (`helperApp.ts:262-288`).

## 2. Does a child of the helper inherit Full Disk Access?

Yes, when the helper is the responsible process, and the launch path already makes it so.

macOS charges a TCC check to the responsible process, which a child inherits from its parent unless the parent disclaims. Averil relies on this: the app is launched by LaunchServices, so it is responsible for itself, and `startService` spawns `imsg serve --socket ~/.imsg/service.sock` as a plain child with `IMSG_CLIENT` set to the app's bundle id (`~/src/eaiden/desktop/mac.js:132-152`). The contract states the rule and the restart rule for a grant given while the child is running (`~/src/eaiden/docs/contracts/desktop.md:40-62`).

codecast's helper is in the same position. `cast _disclaimed` execs the helper with `responsibility_spawnattrs_setdisclaim` (`packages/cli/src/disclaim.ts:1-34`), and `client.ts:24-27` says why: without it the grant would be charged to the CLI or daemon (bun). A disclaimed helper is responsible for itself, which is why its own Accessibility and Screen Recording grants work today. The `open -n` route gives the same result through LaunchServices. A child the helper starts with an ordinary spawn (Foundation `Process` or `posix_spawn` without the disclaim attribute) inherits the helper as its responsible process, so it is charged to `sh.codecast.computer`. Neither the terminal nor the daemon is in the chain.

The child's own signature does not matter for this; Averil's bundled imsg is the same ad-hoc `bun build --compile` output as `~/src/imsg/dist/imsg` (`Identifier=a.out`, `Signature=adhoc`). The Automation check works the same way: imsg sends through `osascript` (`~/src/imsg/src/mac/messages/applescript.ts:7`), whose responsible process is again the helper, so the prompt reads "codecast computer wants to control Messages". imsg reads Automation state for the bundle named in `IMSG_CLIENT` (`~/src/imsg/src/mac/messages/backend.ts:57`), so the helper must set `IMSG_CLIENT=sh.codecast.computer`.

The agents on this machine show why the service is needed: they run disclaimed under their own identity, and this session's shell is refused the user TCC database (`sqlite3 -readonly …/TCC.db` answers "authorization denied"). An agent reading through `~/.imsg/service.sock` needs no grant of its own.

## 3. Info.plist and entitlements

Both are needed. The helper is signed with the hardened runtime (`--options runtime`), and under it an Apple event to another app is refused unless the responsible app carries `com.apple.security.automation.apple-events`; without `NSAppleEventsUsageDescription` macOS refuses silently instead of prompting. Averil carries both (`~/src/eaiden/desktop/entitlements.mac.plist`, `electron-builder.config.js:22`). The installed helper has neither: its Info.plist has only `NSAccessibilityUsageDescription`, and `codesign -d --entitlements -` prints none. Full Disk Access needs no key or entitlement.

Build changes, all in `packages/cli/scripts/build-with-native.ts`:

1. Add to the Info.plist template (`build-with-native.ts:183-198`):
   `<key>NSAppleEventsUsageDescription</key><string>codecast sends your messages through Messages when you ask it to.</string>`
2. Write an entitlements plist with `com.apple.security.automation.apple-events = true` and pass `--entitlements <file>` when signing the bundle. `signAndVerify` (`build-with-native.ts:113-117`) is shared with the browser icon helper, so give it an optional entitlements argument rather than changing every caller.
3. Build imsg (`bun build --compile` from `~/src/imsg`, or a pinned release artifact, since the CI runner has no `~/src/imsg`), copy it to `Contents/Helpers/imsg`, and sign it before the outer bundle. The variant above signed it with `--options runtime` and no JIT entitlements and `imsg --version` ran, but a full `serve` under load was not exercised; the CLI's own bun binary is signed without the hardened runtime (`scripts/build-binaries.sh:89`), and signing imsg the same way, or adding `com.apple.security.cs.allow-jit`, removes the risk.
4. Bundle size grows by the imsg binary (64 MB for the current `dist/imsg`), and the whole helper tar is embedded in the CLI. Worth measuring; a thinner option is downloading imsg into the bundle at materialize time, but that changes the bundle's seal after signing, so it would have to live outside the bundle and be verified by team before exec.

Helper changes in `native/computer-use-macos/Sources/CodecastComputerUse/main.swift` (argument switch at `main.swift:4142-4177`):

- A `--messages-service` mode with no idle timer that spawns the nested imsg with `serve --socket ~/.imsg/service.sock` and `IMSG_CLIENT=sh.codecast.computer`, restarts it with backoff like `mac.js:140-151`, and restarts it when Full Disk Access flips to granted.
- Start it from the daemon through `cast _disclaimed --` (or `open -n` outside Aqua), keeping a single instance with the existing instance lock pattern (`src/computer/instance.ts`). A LaunchAgent would also work, since launchd-started processes are responsible for themselves.
- Setup: extend the helper's permissions window (`--permissions`) with a Full Disk Access row that deep-links to `x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles`, and an Automation row that runs `imsg permissions --request automation` as the helper's child, only when the person presses it.
- `resetPermissions` clears only Accessibility and ScreenCapture (`permissions.ts:313-325`); add `SystemPolicyAllFiles` and `AppleEvents`.

## Risks to weigh

- **The helper becomes a Full Disk Access process.** Everything it runs gets that access. Today its socket verbs drive the accessibility tree and nothing spawns commands, so the exposure is the nested imsg only. Any future verb that runs a caller-supplied command would leak the grant; the fixed nested path is the guard.
- **The socket is the privacy boundary.** `~/.imsg/service.sock` is mode 600, so every process of the user, every agent included, can read all messages through it. That is the feature, and it is the same as Averil, but it should be an explicit opt-in per machine.
- **The grant row reads "codecast computer".** The name comes from `CFBundleDisplayName` and can change without touching the requirement.

## Real grant test (for a person; not run)

On a Mac with a desktop session, using a build that has the changes above:

1. Install the build so `~/.codecast/computer/codecast computer.app` is the new helper. Run `codesign -d -r- ~/.codecast/computer/codecast\ computer.app` and confirm the requirement matches the block in section 1.
2. Open System Settings, Privacy & Security, Full Disk Access, press +, press Cmd-Shift-G, enter `~/.codecast/computer/`, choose `codecast computer.app`, and switch it on.
3. From a terminal that does NOT have Full Disk Access, start the service the way the daemon would: `cast _disclaimed -- ~/.codecast/computer/codecast\ computer.app/Contents/MacOS/codecast-computer --messages-service`.
4. In the same terminal run `imsg status`. Expected: it reports reading through the service socket, and `imsg ls` lists real conversations. Then confirm the control: `sqlite3 ~/Library/Messages/chat.db 'select count(*) from message'` from that terminal still fails with "authorization denied".
5. Press the Automation row in the helper's setup window. Expected prompt: "codecast computer wants to control Messages". Allow it, then `imsg send <your own address> test` and confirm delivery.
6. Install a second build with a bumped version, rerun step 4 without re-granting, and confirm it still reads. That proves the grants survive an update.
