# Codecast browser bridge

Drive tabs in your **real** Chrome from `cast browser`: your logins, your
session, no profile clone. Once the extension is paired, your Chrome is the
default. A missing or disconnected extension reports a setup or recovery
step; a separate browser is used only when the human explicitly requests it.

```
cast CLI ──ws──▶ bridge host (127.0.0.1, token proven both ways) ◀──ws── this extension ──chrome.debugger──▶ your tabs
```

The host presents itself as a Chrome DevTools endpoint. The browser engine
and every `cast browser` verb (snapshot refs, clicks, typing, screenshots)
work the same way against the real Chrome. Only the transport differs.

Brave and Edge work the same way: both install the extension from the Chrome
Web Store under the same id. `setup` reads the profiles of every one installed
(`packages/cli/src/browser/chromiumBrowsers.ts` lists where each keeps them),
pairs the profile that has the extension, and from then on launches, wakes and
reads cookies from that browser. A profile outside Chrome is named with its
browser, as in `brave:Default`, wherever a profile is named.

## Install (about 3 minutes, nothing to paste)

1. Install [Codecast from the Chrome Web Store](https://chromewebstore.google.com/detail/codecast/odfpgkdaibmjhhnbndgbjlhdbciciifd)
   in the desktop Chrome profile you want agents to use. Chrome keeps this
   installation up to date.
2. In a terminal: `cast browser extension setup`. It starts the bridge host
   on this machine and opens the extension's options page in your Chrome with
   a one-time pairing code and the port already filled in. The page shows the
   code and the port and asks for one click on **Pair**; the worker then
   exchanges the code for a key of this Chrome profile's own and connects. A
   profile that is already paired and connected needs no click: the command
   says so and returns. Otherwise it waits up to thirty seconds for the
   profile to connect and prints one line when it does: `paired <profile>`.
   Only when it does not arrive does the command print the install steps.
3. Check any time with `cast browser extension status`: two green lines, one
   for the host and one for the extension.

If step 2 did not open the page (no Chrome binary at a known path), run
`cast browser extension setup --show-code`. It prints the pairing URL to
open by hand, plus a one-time code and the port to enter under **Details,
Extension options**, **Pair by hand**, followed by **Save and connect**. The
code works once and expires after ten minutes. Without `--show-code` the
command never prints it: these commands run inside agent sessions whose
output syncs off the machine. `--json` follows the same rule
(`--json --show-code` includes the code and the URL). `--profile <name>`
picks the Chrome profile to pair when the extension is installed in several.

The code rides in the URL fragment. A fragment never leaves the browser, and
`options.js` removes it from the address bar as soon as it has read it, so
the code does not linger in history or in a screenshot. On macOS the URL
reaches Chrome through `osascript` on stdin, never as a process argument,
because every user on a Mac can read every other user's process arguments.
The first run may show a macOS prompt asking whether your terminal may
control Google Chrome.

Chrome warns that the extension can use the debugger API. That is the point:
`chrome.debugger` is what lets cast drive tabs.

## On a cloud host

A cloud host (Linux or a cloud Mac) has no person to install from the Web
Store or press **Pair**, so cast does both on the Chrome it runs there:

- **Which Chrome.** A session on a host drives its owner's laptop Chrome
  through the laptop link while the laptop is online, and the host's own
  Chrome otherwise. The host's Chrome renders on the host's screen (Xvfb on
  Linux, the login session on a Mac), which the app shows in a session's
  watch pane and the host screen pane.
- **Install.** Every cast build carries this directory (`shipped.mjs` lists
  the files; the build writes them into `packages/cli/src/browser/extension.tar`).
  The host's Chrome starts with `--enable-unsafe-extension-debugging`, and cast
  loads the carried copy over CDP (`Extensions.loadUnpacked`) on every start:
  branded Chrome ignores `--load-extension` since 137, and a Mac honours
  force-install policy only under MDM. The manifest `key` gives the load the
  Store's id. The host's extension always matches its cast, whatever the
  Store has published. A copy loaded this way opens no setup page, since nobody
  on a host would close it.
- **Pairing.** The first time, cast mints a one-time code on the host's own
  bridge and hands it to the extension's worker over CDP, the two steps the
  options page's **Pair** button runs. The key lives in the profile, so later
  starts reconnect without pairing.
- **Logins.** `cast browser sync <site>` on the host asks the laptop to carry
  that site's cookies from its Chrome into the host's Chrome.

`cast browser extension status` on a host says which Chrome a session uses
and whether the extension is connected. `CAST_BROWSER_HOST_EXTENSION=0` drives
the host's Chrome over CDP alone. Each user on a host gets a bridge port of
their own (40000 plus their uid modulo 1700), so several logins on one box do
not collide.

## Why there is an offscreen page

Chrome treats a bare service worker as disposable: it ends the worker after
30 seconds without an event, and on macOS it puts a process that hosts only a
worker in the background tier, where a busy machine gives it almost no CPU.
Measured on 2026-09-17: the worker's process sat at scheduling priority 4,
runnable, with 0.6 seconds of CPU in 25 minutes, and its 20 second keepalive
went silent for five minutes at a time, while an extension with a page in its
process sat at priority 47 in the same Chrome and answered at once.
`offscreen.html` is that page for this extension. It messages the worker every
20 seconds, which is an event, so the idle clock never runs down, and its
presence keeps the process at normal priority. The worker creates it at every
boot and checks it on every alarm.

The same throttling applies to a tab that is not visible, and every agent tab
is opened in the background so it never takes the human's screen. On a busy
machine that tab's renderer answers nothing for tens of seconds. Chrome's own
switch for this is `--disable-renderer-backgrounding`. The CLI also passes
`--silent-debugger-extension-api`, which drops the "started debugging this
browser" bar Chrome otherwise pins on every attached tab. It passes both when it
starts Chrome itself, and `cast browser chrome launcher` installs a Dock app
that does the same; a Chrome opened from Chrome's own Dock icon keeps the
defaults.

## Releasing to the Chrome Web Store

The store is the only distribution Chrome updates on its own; an unpacked load
never updates itself, and self-hosted packages are refused on macOS and
Windows outside enterprise policy. So every install that should follow fixes
comes from the [published store listing](https://chromewebstore.google.com/detail/codecast/odfpgkdaibmjhhnbndgbjlhdbciciifd).

- `bun packages/browser-extension/release.mjs --dry-run` builds the package:
  the shipped files with the version bumped and the development `key` removed.
- The "Cut Chrome extension release" workflow (`cut-extension-release.yml`)
  builds, uploads, submits for review, then commits the version bump and tags
  `extension-vX.Y.Z`. Its secrets are an OAuth client and refresh token for the
  store owner's account plus the publisher and item IDs.
- `store/listing.md` holds the listing text, the permission justifications and
  the privacy disclosures; change it in the same commit as the behaviour.
- Every version goes through review (a day to a week). Meanwhile the CLI can
  be ahead of installed extensions: the host reports both protocol numbers,
  `status` says so when they differ, and a host change must keep accepting
  the previous extension protocol for one release.

## Store identity and development loads

The published extension ID is `odfpgkdaibmjhhnbndgbjlhdbciciifd`. Its public
key is committed in `manifest.json` so an unpacked development load uses the
same ID. The ID and install URL live in
`packages/shared/contracts/browserExtension.ts`; the CLI reuses them in
`bridge/protocol.ts`. The protocol test checks that the manifest key derives
this exact ID. The private signing key belongs to the Chrome Web Store.

For extension development only, open `chrome://extensions`, enable Developer
mode, choose **Load unpacked**, and select `packages/browser-extension`.
Do not run the unpacked and store copies together. The old development ID was
`dfimhlggoaabdefnfhlpboehapdaakol`: disable that copy before installing the
store extension, update the CLI, then run `cast browser extension setup` again.
An already paired development copy keeps working until you make the switch.

When changing the store identity, retrieve the public key from the existing
listing's Package tab; do not generate a replacement key. The store package
omits `key`, and the store signs it with its own key on upload.

## Use

```bash
cast browser open https://example.com          # opens the session's own tab in your Chrome
cast browser snapshot -i                       # every verb works as it does against the clone
cast browser tabs                              # this session's tabs; the rest are yours
cast browser open --real https://example.com   # or ask for the real Chrome on one verb
cast browser extension status                 # verify the extension connection
cast browser target                            # prints the current choice
```

Once the extension is paired, your Chrome stays the default even when the
bridge host or extension disconnects, and a command repairs what it can
before it reports anything. It starts the bridge host if none is running,
stopping a stale host of ours that holds an old token. It waits eight
seconds for the extension, which reconnects to a fresh host on its own. If
Chrome is not running, it starts Chrome (its normal window appears once)
and waits up to a minute for the extension to load. If Chrome runs
but the extension's worker has not called in, it gives the worker's own
30 second alarm its chance, then opens the extension's options page with
`#wake`, which starts the worker; the page closes itself. That wake is sent
once per outage across every session on the machine (the outage is named
by the extension's last successful connection, so a reconnect earns the
next one), and only by a verb that needs a page: `cast browser extension status` reports and
repairs nothing. Only when all of that fails does the command report the
problem and how to reconnect. The
extension side never gives up either: it retries every five seconds while
its worker lives, its alarm retries every thirty seconds after Chrome ends
the worker, and a token rejection keeps the alarm going rather than waiting
for a person. Nothing rotates the token except `cast browser extension
revoke`. `--clone` uses
the agent browser for one command; `target clone` opts the session out and
`target real` switches it back. `cast browser target` says which browser is
selected and why. Real mode is a second engine session, keyed `<session>-real`, on
the bridge port, so a session can hold a tab in each browser without the two
colliding. A session that meets a sign-in wall in the agent browser is told
that your Chrome already holds the login and how to get there.

Rules the CLI enforces in real mode:

- A session acts only on a tab it opened, or one you name with `--tab`. It
  never touches your other tabs, and it never falls back to a free tab.
  Without a session id (a human at a bare shell) the CLI picks an existing
  tab.
- The session's tab opens in the background. Focus stays where you had it.
- `cast browser stop` closes the session's tab. The reaper closes it the
  same way when the session ends.
- `grant` and `login` drive the clone only: the extension cannot grant site
  permissions in your Chrome, and your Chrome already holds your logins.
  Asked for the real Chrome, they refuse before anything opens a tab there.
  `eval` runs in both: it is one `Runtime.evaluate` on the tab's debugger
  session, which the extension forwards like any other command.

## What you see while a session drives a tab

- **One Chrome tab group named `Cast`**, in red, where every tab an agent
  opens in your Chrome lives, whichever session opened it. New tabs join it
  in the window that already holds it. Chrome opens a new tab inside the
  active tab's group, so a tab you open yourself next to an agent's would
  land in `Cast` and wear its colour; the extension moves such tabs back out
  at once, since the group means agent tabs. It remembers the groups and tabs
  it created and touches only those: a group you made yourself is never
  renamed or adopted by a session. Inside the group each session
  sees only its own tabs: the bridge host scopes what a session's engine can
  discover to the tabs that session opened or was granted, so one session's
  frozen tab cannot stall another's commands, and a session cannot close or
  navigate a tab it did not open by accident. Sharing is deliberate: `cast
  browser tab switch <id>` asks the host to grant that tab, and the host
  grants only agent tabs, never yours.
  The group's title never changes while a session works: any change to it
  resizes the chip and shifts every tab after it. The group disappears with
  its last tab.
- **A frame around the driven page**, a soft gradient in the group's colour,
  and a pointer in the same colour that glides to wherever the agent's mouse
  events land and pulses on a click, then fades after a few seconds of
  stillness. Neither takes clicks, and the extension hides both for every
  screenshot, so captures show the page alone. The extension injects it through the debugger
  session it already holds, not as a content script, and it runs its script
  in an isolated world, drawing inside a closed shadow root on an element
  with no id, class or data attribute: the page cannot reach the script,
  cannot watch for the moment before a screenshot, and cannot write a
  stylesheet rule against the element in advance. (The DOM is shared, so a hostile page can still remove the
  element; Chrome's infobar and the tab group are not the page's to touch.)
  It goes away when the session detaches. The extension also refreshes a
  heartbeat in the page every three seconds, and the border hides itself
  when eight seconds pass with none, so cancelling the debugger yourself, or
  a crashed host, cannot leave the frame behind. The same script stamps the
  tab as an agent's (a `codecast-agent-tab` key in the tab's sessionStorage,
  plus a `cast:driven` event) before any page script runs. codecast's own
  pages read it and boot at once: without it, a codecast page in a
  background tab of a Chrome that owns the desktop app would wait two
  minutes for you to look at it, then open in the app instead.
- **A second script, `page.js`, in agent tabs only.** The worker injects it
  with `chrome.scripting` into the top frame of a tab an agent drives or has
  handed to you, and into no other tab; this is what the `scripting`,
  `webNavigation` and `<all_urls>` permissions are for. While an agent drives
  the tab it removes other extensions' injected frames and password manager
  overlays, which make Chrome refuse debugger commands. During a handoff
  (`cast browser handoff`) it removes nothing and draws a card that says what
  the agent needs from you, with one Continue button that accepts only a real
  click.
- **The codecast icon in the toolbar.** Its badge says who has the tab in
  view: RUN while an agent drives it, WAIT while an agent waits on you there,
  ON while you have lent it. Click it for a small popup: the tab's role with
  a button to lend it, take it back or continue a handoff, the connection in
  one line, the tabs a session holds right now under their group names
  (click one to show it), and Reconnect and Settings buttons.
  The settings page (the same one pairing opens) explains all of this with
  live status and keeps the pair by hand form for the rare machine where
  setup cannot open Chrome.
- **Chrome's own infobar:** *"Codecast" started debugging this
  browser*. Chrome shows it for as long as any tab is attached. While a tab
  is attached the extension also holds a debugger session on its own service
  worker (see below), which adds no time to the banner. **Cancel** detaches
  at once; the extension notices and lets the tab go. An extension
  cannot suppress this infobar. The only ways around it are to launch Chrome
  with `--silent-debugger-extension-api`, or to install the extension through
  an enterprise force install policy. Neither is part of this workflow.

## Security posture

- **What the token grants.** Any local process that holds the token and can
  reach `127.0.0.1:<port>` can drive every tab in this Chrome as you: read
  pages, click, type, screenshot. Treat it like a password to the browser you
  are signed in to.
- **Nobody trusts the port.** Any local account can bind the port while no
  host is running (after a reboot, a crash, `extension revoke`). So the
  token never crosses the wire on the extension side, and neither end trusts
  a server for answering: the extension sends a fresh nonce with
  `HMAC(token, "ext:" + nonce)`, the host answers `HMAC(token, nonce)`, and
  the extension executes nothing until that answer checks out. A host that
  cannot answer is treated like a bad token: the socket closes, the quick
  retries stop, and the 30 second alarm keeps asking, since the host that
  answered may be a stale one about to be replaced. The CLI does the same before it ever
  presents the token: `/healthz?nonce=` must return
  `HMAC(token, "healthz:" + nonce)`, and every function that builds a token
  carrying URL takes a proven host, so the compiler refuses a path that
  skips the check.
- **The token stays off the process table and out of transcripts.** The
  engine gets the bridge URL through `AGENT_BROWSER_CDP` in its environment,
  not `--cdp` on its command line; the pairing URL sits in a 0600 file under
  `~/.codecast/browser` that a `file:` page forwards from, so Chrome's command
  line carries a path; `setup` prints a pairing code only with
  `--show-code`, and no command prints a profile's key; and
  the transcript redactor masks the two shapes it could be printed in
  (`token  <hex>` and `/devtools/browser/<hex>`).
- **Who can reach the port.** Only local processes. The host binds loopback
  only. JavaScript on a web page can also open `ws://127.0.0.1`, and three
  checks stop it: a page cannot read the token file
  (`~/.codecast/browser/bridge.json`, mode 0600); the host refuses any
  WebSocket upgrade that carries an `http(s)` Origin header before it looks
  at the token (a page always sends one, the extension sends
  `chrome-extension://`, the CLI sends none); and the HTTP face rejects any
  `Host` other than loopback, which defeats DNS rebinding.
- **Revoke.** `cast browser extension revoke` rotates the token and stops the
  host. The extension is cut off at once, and nothing can drive the browser
  until `setup` hands it the new token. Removing the extension, or toggling
  it off in `chrome://extensions`, is the hard stop.
- **Scope.** The extension holds no remote endpoints and sends nothing off
  the machine; its pages load no remote resource. In `chrome.storage.local`
  it keeps the pairing (`bridge`: the port, this profile's key, a one-time
  code until it is used, the shared token of an older CLI), a random profile
  id, where agent tabs open, the last 24 connection log lines, and the ids
  and URLs of the tabs it created for agents. In `chrome.storage.session` it
  keeps which tabs and groups are the agents', which you lent or took back,
  pending handoffs and when each agent tab was last driven. It reports the
  URL and title of every open tab to the bridge host, which shows a session
  only its own. A tab group is a grouping hint and grants nothing: every tab
  still needs its own attach.
- **Loss of the host.** When the socket to the host drops, the extension
  detaches every tab, so your browser is never left wearing debugger banners
  with nobody on the other end.

## Why a WebSocket instead of Chrome native messaging

Native messaging makes Chrome spawn and own the host process, the reverse of
what cast needs: many short lived CLI processes sharing one long lived
connection, which needs a local socket anyway. It also needs a manifest at
the OS level that names the extension ID, installed per user in a directory
specific to the browser. The loopback WebSocket is one moving part that
serves both sides, and the open socket keeps the MV3 service worker alive
(Chrome 116 and later). The host pings every 20 seconds, and a
`chrome.alarms` tick every 30 seconds reconnects if the worker was ever
torn down. When the socket drops while the worker is awake it retries after
one, two and five seconds first, so a host restart is not a 30 second gap.

Traffic keeps the worker alive only while the worker gets CPU. Chrome runs
an extension's service worker process at background priority, and on macOS
that process is throttled hard: on a loaded Mac the same work ran 14 times
slower there than at normal priority. Chrome pings a running worker and ends
it when 30 seconds pass without an answer, so a starved worker died in the
middle of commands and a new one started seconds later. No process outside
Chrome can lift that throttling. Chrome skips the ping check for a worker
with DevTools attached, so while it holds any tab the worker keeps a
`chrome.debugger` session on itself, and the host waits up to five minutes
of silence before it gives up on the socket. A starved worker is now slow,
not gone.

## Smoke harness

```bash
bun packages/browser-extension/smoke.mjs                                       # headless scratch Chrome
SMOKE_HEADED=1 bun packages/browser-extension/smoke.mjs                        # watch it happen
SMOKE_ENGINE=/path/to/agent-browser bun packages/browser-extension/smoke.mjs   # pick the engine binary
SMOKE_KEEP=1 bun packages/browser-extension/smoke.mjs                          # leave the scratch dirs in place
```

It launches a **separate** Chrome with a scratch profile (your running
browser is never touched), loads this extension unpacked, checks that Chrome
gave it the ID the CLI expects, pairs it the way `setup` does (opens the
forwarding page over a temporary CDP port, asserts it landed on the options
page, that a new token waited for the Pair click, and that the fragment was read and
cleared), and prints PASS or FAIL per check. First the handshake against the
real extension: a squatter that answers like a host but cannot prove the
token gets no op executed, and the real host turns away an extension paired
with a wrong token. Then four parts:

1. The built in driver: every verb (open, snapshot, find, click, type,
   press, eval, shot, tabs) through `cast browser --real`.
2. The browser engine (agent-browser) pointed at the bridge with `--cdp`:
   open, snapshot, click, screenshot, tab list. Skipped with a note when no
   engine binary is installed.
3. A raw CDP client on the bridge, for what only the bridge adds: a
   background create into a named group, the group title holding still
   while a command runs, the border around the driven page, and a screenshot
   that does not show it.
4. The product path: the paired-extension default, then the plain verbs (open,
   snapshot, click, shot, tabs, stop) on the engine driver, with the CLI's
   state isolated from the machine's. It asserts the tab landed in one group
   named for the session, a second tab from `open --new-tab` joins the same
   group, the overlay is in the DOM but not in the screenshot, the reaper
   closes the tab of a session that ended, and `stop` closes the session's
   own tab.

It needs an unbranded build (Chrome for Testing or Chromium; branded Chrome
137 and later ignores `--load-extension`). It finds one in the puppeteer or
playwright caches, or install one with
`npx @puppeteer/browsers install chrome@stable`.

## Limitations

- `chrome://` pages and the Chrome Web Store cannot be attached (Chrome
  forbids it).
- File uploads: Chrome hands local files to a page through the debugger
  (`DOM.setFileInputFiles`) only when the extension's **Allow access to file
  URLs** switch is on (chrome://extensions → Codecast → Details). It is off
  for every store install and no manifest entry turns it on; the `file:///*`
  in `web_accessible_resources` only serves the setup page. Without it,
  `cast browser upload` builds the files in the page and sets them on the
  input, which ordinary upload widgets accept; turning the switch on gives
  Chrome's own path.
- A background tab draws no frames, and Chrome routes mouse input by
  hit-testing the last frame drawn, so a press there is dropped. The CLI has
  Chrome draw the tab (a one-pixel capture) before each click and while it
  scrolls, then checks the page received the press and fails when it did not.
- Several Chrome profiles can be paired with one bridge host. Each keeps its
  own key and all stay connected; `setup` pins the profile new sessions use,
  and `--browser <id>` moves one session to another. A profile reconnecting
  replaces only its own earlier connection. Store builds from before profile
  keys share one connection: the second such profile stands by while the
  first answers.
- A paired extension that is disconnected remains the default target.
  Repair the connection; a failure never starts a separate browser.
- `setup` opens the pairing page by starting the Chrome binary on the page's
  file path. Chrome's process singleton hands that to the Chrome that owns the
  default profile, or starts it. This is the only way to pick your Chrome over
  the agent browser: both are the same app bundle, so `open`, AppleScript and
  JXA's `Application(pid)` all address whichever instance Launch Services
  answers for, and with the agent browser running that was the agent browser.
- The options page is web accessible to `file:` pages for that hop. Any local
  HTML file could therefore open it with a token of its own, which is why a
  token the extension does not already hold is offered and waits for a click.
- After editing any shipped file, run `cast browser extension reload`: an
  unpacked extension does not reload itself, and the command asks the running
  worker to reload and waits for it to reconnect. A manifest change still
  needs the reload at `chrome://extensions` (the worker cannot re-read it).
