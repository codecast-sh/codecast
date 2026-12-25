// The preload every Codecast window loads.
//
// The shared half of the bridge — versions, deep links, update status,
// notifications and window roles, shortcuts, the palette and compose popup,
// screen-share sources, the host policy, detached tab windows — is
// @platform/desktop's `createBridge`, so it is one implementation across every
// app on that shell, buffering rules included. Codecast's own half is spread
// over it below: the OS permission surface, the people window, the voice
// window and its shapes, the popped out face row, and meeting detection with
// its offer window. None of those exist in the package, and each is described
// where it is defined.
//
// The exposed object is the same shape it has always been, on the same global,
// hitting the same IPC channels.
const { contextBridge, ipcRenderer, webFrame } = require("electron");
const { createBridge, bufferedChannel } = require("@platform/desktop");

// The same origin list main.js admits IPC from. The local dev site is on it
// only when main marked this run as one that may use it: see LOCAL_DEV_ALLOWED
// there. A self-hosted server is on it only when main says this run loads it.
const { trustedShellUrl, shellOrigins, LOCAL_DEV_FLAG, CUSTOM_SERVER_FLAG } = require("./shellAuthority");
const origins = shellOrigins({ localDev: process.env[LOCAL_DEV_FLAG] === "1", baseUrl: process.env.CODECAST_URL || process.env[CUSTOM_SERVER_FLAG] });
if (process.isMainFrame && trustedShellUrl(globalThis.location.href, origins)) {
const zoomArg = process.argv.find(a => a.startsWith('--zoom-factor='));
if (zoomArg) {
  const z = parseFloat(zoomArg.split('=')[1]);
  if (z && isFinite(z)) webFrame.setZoomFactor(z);
}

// Registers its buffered listeners (deep-link, update-status, adopt-tab,
// window-role) as it is built, which is the point: this file runs before any
// page JS, so an event main sends during cold start is held and replayed on
// subscribe instead of landing on no listener and being silently dropped.
const shared = createBridge({ ipcRenderer, argv: process.argv });

// The package's bridge is written for the package's own main process. This
// shell has its own main.js, which answers most of that bridge and not these:
// the offline copy of the site, default-client registration for other URL
// schemes, the notification status trio (osPermissions covers that ground
// here), and two calls the web app stopped making (the environment name, the
// palette's new-session press). A method whose channel nobody handles rejects
// when called, so each is taken off and the page sees it as absent, which is
// what the web side already gates on. preload.channels.test.js fails when a
// method is exposed without a handler, or listed here while main.js has one.
const SHARED_WITHOUT_A_HANDLER = ["getWebRelease", "refreshWeb", "setAsDefaultClient", "isDefaultClient", "getNotificationStatus", "testNotification", "openNotificationSettings", "getEnv", "paletteNewSession"];
for (const key of SHARED_WITHOUT_A_HANDLER) delete shared[key];

// The ring window answered; the call window is the one that joins. Buffered
// because that window is usually being CREATED by this very answer — the
// message would otherwise land before the page has a listener, and the person
// would have pressed Join on a huddle nobody joined.
const onCallRingAccept = bufferedChannel(ipcRenderer, "call-ring-accept");

// A room for the voice window to join, and a command from another window
// (press, join, hang up) for the host to carry out. Both buffered: the host is
// persistent, but a request that lands in the second between its page loading
// and its listener mounting is somebody's Talk press, and it must not vanish.
const onCallPanelOpen = bufferedChannel(ipcRenderer, "call-panel-open");
const onVoiceCommand = bufferedChannel(ipcRenderer, "voice-command");
// Another window asked for the call to be shown: the host stops hiding it.
const onCallPanelShow = bufferedChannel(ipcRenderer, "call-panel-show", { latest: true });

// What the host is doing — its walkie and call facts — for every other
// window's talk keys. Latest only: a window that subscribes late wants the
// truth now, not a replay of every partial transcript on the way to it.
const onVoiceMirror = bufferedChannel(ipcRenderer, "voice-mirror", { latest: true });

// A meeting app started on this machine and the shell is offering to record
// it. Buffered like a deep link: the offer is about something happening NOW,
// and one that lands while the renderer is still booting would otherwise be
// dropped in exactly the case it was written for — the app opening because the
// person just sat down to a meeting.
const onMeetingDetected = bufferedChannel(ipcRenderer, "meeting-detected");

// A process of this app died (a window's renderer, the GPU process). Sent only
// to the main window, which reports it; buffered because the report usually
// arrives while the page is still booting after the crash it describes.
const onShellProcessGone = bufferedChannel(ipcRenderer, "shell-process-gone");

contextBridge.exposeInMainWorld("__CODECAST_ELECTRON__", {
  ...shared,
  // OS-level permissions, read from the OS itself (osPermissions.js):
  // { notifications, microphone, camera, screen } each "granted" | "ask" |
  // "off" | "unknown". `request` performs the one gesture that makes the OS
  // ask (a notification post, askForMediaAccess, a capture attempt);
  // `openSettings` lands on the kind's System Settings pane.
  getOsPermissions: () => ipcRenderer.invoke("get-os-permissions"),
  // Switch the main window between codecast.sh and local.codecast.sh, in
  // place (a packaged build that never used the local site relaunches into it).
  toggleEnvironment: (path) => ipcRenderer.invoke("toggle-environment", path),
  requestOsPermission: (kind) => ipcRenderer.invoke("request-os-permission", kind),
  openOsPermissionSettings: (kind) => ipcRenderer.invoke("open-os-permission-settings", kind),
  // The two grants that belong to the codecast computer helper
  // (computerPermissions.js): { computerAccessibility, computerScreen }, same
  // vocabulary. Kept out of getOsPermissions because one read runs the CLI and
  // takes seconds; `openOsPermissionSettings` covers both kinds too.
  getComputerPermissions: () => ipcRenderer.invoke("get-computer-permissions"),
  // Installed apps: published pages installed as desktop apps
  // (docs/architecture/installed-apps.md, "Desktop bridge for the web app";
  // installedApps/host.js answers). `install` opens the install sheet and
  // resolves when it closes; `facts` is the sync host window's appInfo feed;
  // `consent` is what the /apps/consent/<id> route reads and answers.
  apps: {
    list: () => ipcRenderer.invoke("apps:list"),
    install: (info) => ipcRenderer.invoke("apps:install", info),
    // {surface: "tray"} opens the menu bar popover (Electron-window host).
    open: (slug, opts) => ipcRenderer.invoke("apps:open", slug, opts),
    uninstall: (slug) => ipcRenderer.invoke("apps:uninstall", slug),
    setGrants: (slug, grants) => ipcRenderer.invoke("apps:set-grants", slug, grants),
    facts: (slug, info) => ipcRenderer.send("apps:facts", slug, info),
    // Codecast's sign-in, from the web app: installed apps cover their page while signed out.
    setSignedIn: (on) => ipcRenderer.send("apps:signed-in", !!on),
    onChange: (cb) => {
      const handler = (_event, apps) => cb(apps);
      ipcRenderer.on("apps:changed", handler);
      return () => ipcRenderer.removeListener("apps:changed", handler);
    },
    consent: {
      get: (id) => ipcRenderer.invoke("apps:consent-get", id),
      answer: (id, answer) => ipcRenderer.invoke("apps:consent-answer", id, answer),
      // The route's natural height: main fits the window to it (consentWindow.js).
      resize: (id, height) => ipcRenderer.send("apps:consent-resize", id, height),
    },
  },
  // The CLI and daemon on this machine (daemonSetup.js). getDaemonSetup:
  // { supported, installed, linked, running }. runDaemonSetup(token) runs the
  // installer with a setup token the page minted: { ok } or { ok: false, error }.
  getDaemonSetup: () => ipcRenderer.invoke("get-daemon-setup"),
  runDaemonSetup: (token) => ipcRenderer.invoke("run-daemon-setup", token),
  // The people window: the floating buddy list (route /people). One per app —
  // openPeopleWindow focuses the existing one. `isPeopleWindow` tells this
  // renderer it IS that window, so it draws the panel and mounts the call and
  // walkie pumps. The always-on-top pin is honored only from that window and
  // persists across launches.
  // The app windows (Chat, Work): `appWindow` names the app THIS renderer is
  // (null in the main window and a plain breakout). `openAppWindow` opens or
  // raises one, on a path when given; `routeNavigate` hands a path to the
  // shell to land in whichever window owns it. All absent on older builds.
  appWindow: (process.argv.find((a) => a.startsWith("--app-window=")) || "").split("=")[1] || null,
  openAppWindow: (app, navPath) => ipcRenderer.invoke("open-app-window", app, navPath ?? null),
  routeNavigate: (navPath) => ipcRenderer.invoke("route-navigate", navPath),
  // Bring another app to the front by pid (the Chrome holding a tab the
  // daemon just focused). Only the active app may, which this one is when
  // the human has just clicked in it. Absent on older builds.
  raiseApp: (pid) => ipcRenderer.invoke("raise-app", pid),
  isPeopleWindow: process.argv.includes("--people-window"),
  openPeopleWindow: () => ipcRenderer.invoke("open-people-window"),
  // With a voice host the buddy list is the WALL, a shape of that window;
  // opening it is a standing arrangement the host takes up, and this puts it
  // away again. On an older arrangement it closes the people window.
  closePeopleWindow: () => ipcRenderer.invoke("close-people-window"),
  setAlwaysOnTop: (on) => ipcRenderer.invoke("set-always-on-top", on),
  getAlwaysOnTop: () => ipcRenderer.invoke("get-always-on-top"),
  // The voice window (route /call-panel): ONE persistent see-through window
  // that holds everything with a microphone or a face in it: the walkie's
  // ear, the face row floating over the work, the buddy list as a wall, and
  // the call's stage. `isCallPanelWindow` tells this renderer it IS that
  // window.
  //
  // `closeCallPanel` hides it, like the palette; the huddle stays here.
  // `showCallPanel` raises it again from the rest of the app. `openCallPanel`
  // hands it a room — as a command when the renderer has declared itself the
  // host (`voiceHostReady`), in its URL otherwise.
  isCallPanelWindow: process.argv.includes("--call-panel-window"),
  openCallPanel: (roomKey, opts) => ipcRenderer.invoke("open-call-panel", roomKey, opts ?? {}),
  showCallPanel: () => ipcRenderer.invoke("show-call-panel"),
  closeCallPanel: (opts) => ipcRenderer.invoke("close-call-panel", opts ?? {}),
  reportCallPanelState: (state) => ipcRenderer.send("report-call-panel-state", state),
  onCallRingAccept,
  onCallPanelOpen,
  onCallPanelShow,
  // The host declares itself once its page is up: from then on rooms arrive
  // as commands, a hang-up is a hide, and every other window is a remote.
  voiceHostReady: () => ipcRenderer.send("voice-host-ready"),
  // Remotes. A press on a talk key, a join, an answered ring or a hang-up in
  // any other window is sent here and carried out by the host, which holds
  // the only microphone. Resolves false when no host took it, so the caller
  // can act locally on a shell (or in a moment) without one.
  voiceCommand: (cmd, args) => ipcRenderer.invoke("voice-command", cmd, args ?? []),
  onVoiceCommand,
  // A command went unanswered: the shell loads the host's page again. False
  // when it will not (the host holds a call). Absent on older builds.
  voiceHostSilent: () => ipcRenderer.invoke("voice-host-silent"),
  // The host mirrors its walkie and call facts to every other window, and
  // every other window reads them off this.
  voiceMirror: (payload) => ipcRenderer.send("voice-mirror", payload),
  onVoiceMirror,
  // The shapes. One window, because `transparent` and `frame` are decided
  // when a window is CONSTRUCTED: the voice window is born see-through and
  // frameless, and changing shape reshapes it in place rather than handing
  // the call to another window. A call changing shape must never be a call
  // re-joining a room.
  //
  //   float   the face row and its card over the work, anchored to one
  //           remembered corner; a ring, a burst and a call are this shape
  //           in different states, and it never moves between them
  //   panel   the stage, a card the person resizes by its edges
  //   wall    the buddy list, in the people window's own rectangle
  //   idle    nothing: hidden
  //
  // The three setters are what the float needs and the stage does not:
  // `setCallWindowInteractive` decides whether the window takes the mouse at
  // all (off except over a face or the card, so a click on the desktop
  // behind reaches the desktop), `setCallWindowContentSize` keeps the window
  // exactly as big as its row and card, and `setCallWindowDragging` has the
  // shell follow the cursor while a face is held; a drag region would eat
  // the mouse events the renderer needs to know the pointer left. The stage
  // drags by a real drag region instead, since nothing there is competing
  // for those events.
  setCallWindowSize: (size) => ipcRenderer.invoke("set-call-window-size", size),
  getCallWindowSize: () => ipcRenderer.invoke("get-call-window-size"),
  getVoiceWindowState: () => ipcRenderer.invoke("get-voice-window-state"),
  setCallWindowInteractive: (on) => ipcRenderer.send("set-call-window-interactive", on === true),
  setCallWindowContentSize: (size) => ipcRenderer.send("set-call-window-content-size", size),
  setCallWindowDragging: (on) => ipcRenderer.send("set-call-window-dragging", on === true),
  // A ring is up in the host: the dock bounces until the app is activated.
  // The host says when it stops.
  setRingAttention: (on) => ipcRenderer.send("ring-attention", on === true),
  // The face row, popped out of the header into the float. Opening is a
  // standing arrangement that persists across launches; the host reads the
  // flag off its window role (`facesOverlay`) and takes the shape itself,
  // and the header shows one chip that brings the row back.
  openFacesWindow: () => ipcRenderer.invoke("open-faces-window"),
  closeFacesWindow: () => ipcRenderer.invoke("close-faces-window"),
  // Meeting detection: the shell polls the names of running programs (and
  // nothing else) while the setting is on, and offers to record when a meeting
  // app starts. The ANSWER lives here in the web layer — main never starts a
  // recording, it only says a meeting looks like it began.
  onMeetingDetected,
  onShellProcessGone,
  // Edit > Undo/Redo (or its ⌘Z) pressed while focus was not in a text field:
  // the menu takes the key before the page, so the shell hands the press to
  // the web app's undo (editUndo.js). Returns an unsubscribe.
  onAppEditCommand: (cb) => {
    const handler = (_event, command) => { if (command === "undo" || command === "redo") cb(command); };
    ipcRenderer.on("app-edit-command", handler);
    return () => ipcRenderer.removeListener("app-edit-command", handler);
  },
  // The person's key bindings for the chords the menu bar repeats (menuKeys.js).
  setMenuKeys: (keys) => ipcRenderer.send("set-menu-keys", keys ?? null),
  getMeetingDetect: () => ipcRenderer.invoke("get-meeting-detect"),
  setMeetingDetect: (patch) => ipcRenderer.invoke("set-meeting-detect", patch ?? {}),
  // Mute this device (deviceMute.js): kept in this machine's settings.json.
  getDeviceMuted: () => ipcRenderer.invoke("get-device-muted"),
  setDeviceMuted: (muted) => ipcRenderer.invoke("set-device-muted", muted === true),
  onDeviceMutedChanged: (cb) => {
    const handler = (_event, muted) => cb(muted === true);
    ipcRenderer.on("device-muted-changed", handler);
    return () => ipcRenderer.removeListener("device-muted-changed", handler);
  },
  // The meeting-offer window: the record-this-meeting card as a small
  // chromeless corner window (route /meeting-offer). It renders the offer AND
  // runs the recording it starts, so the shell only reshapes the window
  // around the content it reports (the first report is the reveal — always
  // without focus), hides it on request, and lands "open the transcript" in
  // the main window.
  // A see-through window (createShellWindow): the boot page and the route
  // loader paint nothing in it, so loading is invisible.
  isTransparentWindow: process.argv.includes("--transparent-window"),
  isMeetingOfferWindow: process.argv.includes("--meeting-offer-window"),
  meetingOfferSize: (size) => ipcRenderer.send("meeting-offer-size", size),
  meetingOfferHide: () => ipcRenderer.send("meeting-offer-hide"),
  meetingOfferOpenCall: (id) => ipcRenderer.send("meeting-offer-open-call", id),
  // The ring window: an incoming huddle as a small chromeless corner card
  // (route /call-ring). A ring is the one huddle surface that arrives
  // unannounced, so it cannot live inside an app window — the person it is
  // for is usually looking at something else.
  //
  // `callRingAnswer` hands the room to the CALL window rather than joining
  // here: the media plane is a per-renderer singleton, so answering in this
  // card would put the huddle in a corner with no stage and no controls.
  isCallRingWindow: process.argv.includes("--call-ring-window"),
  openCallRingWindow: () => ipcRenderer.invoke("open-call-ring-window"),
  callRingSize: (size) => ipcRenderer.send("call-ring-size", size),
  callRingHide: () => ipcRenderer.send("call-ring-hide"),
  callRingAnswer: (inviteId, roomKey) => ipcRenderer.send("call-ring-answer", inviteId, roomKey),
});

}
