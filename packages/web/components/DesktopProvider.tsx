import { inHuddle } from "../lib/calls/huddlePresence";
import { withInboxView } from "../lib/inboxViewHistory";
import { useRef, useState, useSyncExternalStore } from "react";
import { useWatchEffect } from "../hooks/useWatchEffect";
import { useRouter } from "next/navigation";
import { useLocation } from "react-router";
import { useMutation, useConvexAuth, useConvex } from "convex/react";
import { useQueryNoThrow } from "../hooks/useQueryNoThrow";
import { armFloorRestart, floorRequestDue, isBelowFloor } from "../lib/desktopFloor";
import { liveCallHere, subscribeLiveCall } from "../lib/calls/liveCall";
import { whenInputQuiet } from "../lib/inputQuiet";
import { updateCardState } from "../lib/desktopUpdateState";
import { api } from "@codecast/convex/convex/_generated/api";
import {
  isDesktop,
  desktopApps,
  updateBadge,
  onDeepLink,
  checkDesktopUpdate,
  onUpdateStatus,
  restartForUpdate,
  getDesktopWindowRole,
  subscribeWindowRole,
  checkForUpdate,
  hasInProcessUpdater,
  desktopShellVersion,
  notifyNative,
  requestNotificationPermission,
  hasBrowserNotificationPermission,
  installDesktopInputTracker,
  planDeepLinkArrival,
  installWindowRoleTracker,
  reportDesktopWindowState,
  isDetachedTabWindow,
  isSatelliteWindow,
  isPaletteWindow,
  navigateFromHere,
  onCallPanelHandback,
  onVoiceMirror,
  onShellProcessGone } from "../lib/desktop";
import { track } from "../lib/analytics";
import { watchCallWindowSilence } from "../lib/calls/callWindowSilence";
import { runPlaced } from "../lib/desktopApps";
import { conversationRefInPath, deepLinkSessionId } from "../lib/pathLabel";
import { cleanNotificationBody } from "../lib/notificationText";
import { notificationActor, notificationRoute, notificationTypeLabel, sessionLabel } from "../lib/notificationTypes";
import { recordNotificationMiss } from "../lib/notificationNudge";
import { isChatContextOnScreen } from "../lib/chatFocus";
import { useOsPermission } from "../hooks/useOsPermissions";
import { soundChatMessage } from "../lib/sounds";
import { useInboxStore } from "../store/inboxStore";
import { showBrowserHandoffToast } from "./BrowserHandoffToast";
import { parseInstallDeepLink } from "../lib/installedApps";
import { installFromDesktop } from "../hooks/useInstalledApps";
import { useNeedsInputCount } from "../hooks/useNeedsInputCount";
import { usePresenceReporter } from "../hooks/usePresenceReporter";
import { useNotificationDelivery } from "../hooks/useNotificationDelivery";
import { agentAlertsSuppressed } from "../lib/notificationDelivery";
import { requestAnsweredSince } from "../hooks/useSyncInboxSessions";

import { useMountEffect } from "../hooks/useMountEffect";
import { Button } from "./ui/button";
// A native banner is for something that JUST happened. Rows older than this at
// the time we first see them (a sleep/offline gap replaying on reconnect) stay
// in the bell but don't banner — the phone already covered the away window,
// and a wake shouldn't replay a storm of stale banners on top.
const BANNER_FRESH_MS = 3 * 60_000;

// A seat the WALKIE holds — a burst being spoken or heard — is not a huddle.
// Reported as one, every other window would say "in a huddle in another
// window" for the length of a sentence somebody is speaking into a DM.
//
// The engine is loaded lazily, on the desktop only: this provider wraps every
// page, and the walkie pulls the media stack in with it.
let walkie: typeof import("../lib/calls/walkie") | null = null;

const SESSION_BANNER_TYPES = new Set(["session_idle", "permission_request", "session_error"]);

/** A session row's banner names the session, from the row's conversation or the
 *  local store, so rows written before the server titled them read right too.
 *  A ready session needs no event word; the rest say what happened. */
function sessionBannerTitle(n: { type?: unknown; conversation_id?: unknown; conversation?: any }): string | null {
  const type = typeof n.type === "string" ? n.type : "";
  if (!n.conversation_id || !SESSION_BANNER_TYPES.has(type)) return null;
  const st = useInboxStore.getState() as any;
  const id = String(n.conversation_id);
  const conv = n.conversation ?? st.conversations?.[id] ?? st.sessions?.[id];
  const name = sessionLabel(conv);
  if (!name) return null;
  return type === "session_idle" ? name : `${name} · ${notificationTypeLabel(type, conv?.agent_type)}`;
}

/** Exported for the call seam tests: a LiveKit reconnect must read as still
 *  in the huddle, which this answers from the store's `phase` alone. */
export function DesktopProvider() {
  const router = useRouter();
  const convex = useConvex();
  const initRef = useRef(false);
  const [update, setUpdate] = useState<{ current: string; latest: string } | null>(null);
  // This window asked for the update. A finished download does not clear it.
  const [requested, setRequested] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [stalled, setStalled] = useState(false);
  // Real download progress from Electron's own auto-updater (works when
  // Squirrel is alive). The daemon-driven "Update now" path can't report a
  // percentage, so it falls back to the indeterminate bar below.
  const [ipc, setIpc] = useState<{ status: string; version?: string; percent?: number } | null>(null);
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const [minimized, setMinimized] = useState(false);
  const requestDesktopUpdate = useMutation(api.users.requestDesktopUpdate);

  // The version floor, judged from the user agent rather than the bridge: a
  // build whose preload died (1.1.100) has no bridge, so every bridge-based
  // check above reads it as a browser and it never learns it must update. The
  // floor query is public and the version is in the user agent, so this window
  // can tell on its own that it is below the floor and start the update with
  // no click, through the same paths the button uses. Also the only route that
  // reaches a machine whose daemon runs from a source checkout: the daemon
  // command is forced, and forced runs skip the dev-mode gate.
  const shellVersion = useRef(desktopShellVersion()).current;
  const { isAuthenticated, isLoading: authLoading } = useConvexAuth();
  // Installed apps cover themselves while Codecast is signed out (installed-apps.md): main learns it from here.
  useWatchEffect(() => {
    if (!authLoading) desktopApps()?.setSignedIn?.(isAuthenticated);
  }, [authLoading, isAuthenticated]);
  const floor = useQueryNoThrow(api.systemConfig.getMinDesktopVersion, shellVersion ? {} : "skip").data ?? null;
  const belowFloor = isBelowFloor(shellVersion, floor);
  // A live call here, or in another of the app's windows (the shell's role).
  const liveHere = useSyncExternalStore(subscribeLiveCall, liveCallHere, liveCallHere);
  const role = useSyncExternalStore(subscribeWindowRole, getDesktopWindowRole, getDesktopWindowRole);
  const liveAnywhere = liveHere || role.anyLive;

  const startUpdate = () => {
    setStalled(false);
    setRequested(true);
    setAttempt((a) => a + 1);
    // Newer desktop builds download in-process and report real progress over
    // IPC (the `ipc` state below), then swap + relaunch on "Restart". Older
    // builds lack that, so fall back to the daemon path (silent download +
    // forced restart) — which still ships via the working CLI auto-update
    // channel, so it can at least carry the user to a build that has the
    // in-process updater.
    if (hasInProcessUpdater()) {
      checkForUpdate({ manual: false });
    } else {
      requestDesktopUpdate({}).catch(() => setRequested(false));
    }
  };

  // Dock badge = the sidebar's NEEDS YOU count (same hook, so they can't
  // drift): sessions where the ball is in the user's court, mine-scoped, over
  // the authoritative inbox set. It used to count `has_pending || is_idle` over
  // the raw never-prune cache — i.e. every finished session ever synced — which
  // pinned the badge at 99+ forever.
  const needsInputCount = useNeedsInputCount(isDesktop());
  useWatchEffect(() => {
    if (!isDesktop()) return;
    updateBadge(needsInputCount);
  }, [needsInputCount]);

  // Report "a human is at this desktop" so the server holds mobile pushes
  // while you're here (pushRouter.ts). Runs on web and Electron alike.
  usePresenceReporter();

  const notifications = useQueryNoThrow(api.notifications.list, {}).data;
  useNotificationDelivery(isAuthenticated && notifications !== undefined);
  // The latest rows, for a banner asking at show time whether its row still stands.
  const notificationsRef = useRef(notifications);
  notificationsRef.current = notifications;
  const mountedAtRef = useRef<number>(Date.now());
  const seenIdsRef = useRef<Set<string>>(new Set());
  const initializedRef = useRef(false);
  // Which unread chat notifications have their message in the store. A chat
  // banner waits for its row, so the room it opens already holds the line;
  // this wakes the loop when one lands.
  const chatRowsHeld = useInboxStore((s) => {
    let out = "";
    for (const n of notifications ?? []) {
      if (n.read || n.entity_type !== "chat_channel" || !n.chat_message_id) continue;
      out += s.chatMessages[String(n.chat_message_id)] ? "1" : "0";
    }
    return out;
  });

  const permissionRequestedRef = useRef(false);

  // Whether the OS can actually put a banner on screen (System Settings /
  // browser site permission). Read through a ref inside the notification loop
  // — the loop keys on arrivals, not on readiness changes.
  const { readiness } = useOsPermission("notifications");
  const readinessRef = useRef(readiness);
  readinessRef.current = readiness;

  useWatchEffect(() => {
    if (!notifications) return;
    if (isPaletteWindow()) return;
    const canNotify = isDesktop() || hasBrowserNotificationPermission();

    if (!initializedRef.current) {
      // Seed seen set with all notifications that already existed before mount.
      // We use created_at instead of ID-seeding so that an empty result (unauthenticated
      // query returning []) doesn't cause all subsequent notifications to appear "new".
      seenIdsRef.current = new Set(notifications.map((n) => n._id));
      initializedRef.current = true;
      if (!canNotify && !isDesktop() && !permissionRequestedRef.current) {
        permissionRequestedRef.current = true;
        requestNotificationPermission();
      }
      return;
    }

    const waiting = new Set<string>();
    for (const n of notifications) {
      if (
        !seenIdsRef.current.has(n._id) &&
        // A quiet row belongs in the list, not on screen: the needs-input
        // digest writes one per waiting session and carries their alert in a
        // single fold-up row at the end of the window (convex/notifications.ts).
        !(n as any).quiet &&
        !n.read &&
        n.created_at >= mountedAtRef.current &&
        Date.now() - n.created_at < BANNER_FRESH_MS
      ) {
        const actor = notificationActor(n).name;
        const title = sessionBannerTitle(n) || actor || "Codecast";
        const body = cleanNotificationBody(n.message) || n.message;
        // The same click target the bell computes: a chat banner lands on the
        // message, a task banner on the task — not just "the app, focused".
        // A notification's own in-app link wins, as it does in the bell (notificationHref); an absolute
        // link (an artifact page, a trigger on the web) is not a route the desktop router can take.
        const route = (n.link?.startsWith("/") ? n.link : undefined) ?? notificationRoute(n.entity_type, n.entity_id, n.chat_message_id) ?? undefined;
        // Chat's "already on screen" rule is channel + thread, not path. The
        // shell only sees `/chat/<id>`, so a thread reply while you sit on the
        // channel floor used to look like you were already reading it and the
        // OS banner never went up — and the toast often stayed silent too
        // (notify_level mentions, thread not loaded). Force the banner unless
        // this exact context is open; skip it when it is and the window is
        // focused (the toast owns that case).
        let force: boolean | undefined;
        if (n.entity_type === "chat_channel" && n.entity_id) {
          const msgId = n.chat_message_id ? String(n.chat_message_id) : "";
          const st = useInboxStore.getState() as any;
          const msg = msgId ? st.chatMessages?.[msgId] : undefined;
          // The banner opens the room on this line: wait until the store holds
          // it (the prefetcher, lib/chatPrefetch, is fetching it).
          if (msgId && !msg) {
            waiting.add(n._id);
            continue;
          }
          const threadRootId = msg?.thread_root_id;
          const onScreen = isChatContextOnScreen(String(n.entity_id), threadRootId ? String(threadRootId) : undefined);
          if (typeof document !== "undefined" && document.hasFocus() && onScreen) continue;
          force = !onScreen;
        }
        // `key` lets the desktop shell collapse the same row reported by every
        // open window into one banner; `kind` is the row's type, which decides
        // which of two banners for one conversation wins a same-moment race
        // (a completion beats the permission request it arrived with).
        // A request is announced only while it stands: a row read before the
        // banner goes up (claims, the burst grace) means no banner, and so
        // does a permission answered in the session meanwhile. A finished
        // turn has no such answer to watch: a late message from the agent
        // sets it "working" too, so only the read counts there.
        const sessionId = n.conversation_id ? String(n.conversation_id) : undefined;
        const stillUnread = () => !notificationsRef.current?.find((row) => row._id === n._id)?.read;
        const due = n.type === "permission_request" && sessionId
          ? () => stillUnread() && !requestAnsweredSince(sessionId, n.created_at)
          : n.type === "session_idle" ? stillUnread : undefined;
        notifyNative(title, body, {
          conversationId: n.conversation_id,
          route,
          key: String(n._id),
          kind: typeof n.type === "string" ? n.type : undefined,
          force,
        }, { due });
        // A banner this row deserved could not be shown: the app is unfocused
        // (a focused app is announced by the toast/bell — nothing missed) and
        // the OS-level permission is not granted, so the notifyNative above
        // silently vanished. Feed the nudge banner — a miss overrides its
        // snooze (lib/notificationNudge.ts).
        if (!agentAlertsSuppressed() && readinessRef.current !== "granted" && !document.hasFocus()) {
          recordNotificationMiss({
            actor,
            fromPerson: typeof n.type === "string" && (n.type.startsWith("chat_") || n.type === "mention"),
          });
        }
        // Browser/Electron OS banners are silent by default; the page supplies
        // the same marimba the focused toast plays, so a chat message sounds
        // identical whether the window has focus or not. notifyNative already
        // no-ops when focused (the toast layer owns that case).
        if (typeof n.type === "string" && n.type.startsWith("chat_") && !document.hasFocus()) {
          // Keyed by the chat message, not by this notification row: the
          // in-page toast layer watches the same arrival through the chat rail
          // and sounds it too. One arrival, one sound.
          soundChatMessage(n.chat_message_id ? String(n.chat_message_id) : undefined);
        }
      }
    }
    seenIdsRef.current = new Set(notifications.map((n) => n._id).filter((id) => !waiting.has(id)));
  }, [notifications, chatRowsHeld]);

  const updateDismissed = useInboxStore(s => s.updateClientDismissed);

  useWatchEffect(() => {
    if (!isDesktop() || initRef.current) return;
    initRef.current = true;

    updateDismissed("has_used_desktop", true);

    installDesktopInputTracker();
    installWindowRoleTracker();
    void import("../lib/calls/walkie").then((mod) => {
      walkie = mod;
      // Every other window draws the voice host's walkie and call facts off
      // its mirror: a talk key in this window lights for a burst the host is
      // speaking. Latest-only on the shell's side, so subscribing late starts
      // from the truth.
      onVoiceMirror((payload) => mod.applyVoiceMirror(payload));
    });
    // The shell offers to record a meeting it noticed starting. It picked this
    // window; the answer, and the microphone, are ours.
    void import("../lib/calls/meetingOffers").then(({ installMeetingOfferListener }) => {
      installMeetingOfferListener();
    });

    watchCallWindowSilence();
    // A dead window or GPU process leaves no other trace off the machine.
    onShellProcessGone((report) => track("desktop_process_gone", report));

    // The call panel closing hands its huddle back here.
    //
    // Taking it is an ordinary deliberate join — the seat in `call_members` is
    // already ours, so there is no ring and no permission to re-ask. It carries
    // the mic, camera and scribe state the panel was in, because a handback
    // that muted you would be a bug you could only discover by being talked
    // over. The panel is STILL CONNECTED as this arrives (the shell sends it on
    // the window's close, not after), so this join is what ends the panel's
    // participation, in that order, and the audio has no hole in it.
    onCallPanelHandback(async (payload) => {
      if (!payload?.room) return;
      // Closing the panel is a request to keep the call HERE. Without this
      // the auto-pop would reopen the panel on the same room forever.
      const [{ suppressAutoPopOut }, { takeOverCall }] = await Promise.all([
        import("../lib/calls/popOutCall"),
        import("../lib/calls/callManager"),
      ]);
      suppressAutoPopOut(payload.room);
      void takeOverCall({
        roomKey: payload.room,
        mic: !!payload.mic,
        camera: !!payload.camera,
        scribe: !!payload.scribe,
      });
    });

    // Single in-app navigation path, shared by codecast:// deep links (from the
    // native layer) and the codecast-navigate event (tray/menus/notifications).
    // `tabId` names an open tab of this window that already shows the target
    // (the shell's notification router found it): switch there first so the
    // navigation lands in that tab instead of retargeting the active one.
    const goTo = (path: string | undefined, tabId?: string | null) => {
      if (!path) return;
      // The voice and people windows draw no dashboard: a path landing in one
      // goes to the main window, or the float becomes a page with no way out.
      if (isSatelliteWindow()) return navigateFromHere(path, (p) => router.push(p));
      if (tabId) useInboxStore.getState().switchTab(tabId);

      // Both spellings of "this session": the universal /conversation/<id>,
      // and the inbox carrying one as /inbox?s=<id> — what a session opened
      // from the Chat or Work window arrives as (lib/openIntent). A mounted
      // inbox does not adopt a new ?s= from the URL alone, so without this
      // the path landed and the session on screen never changed. A share
      // link or a short id navigates instead (deepLinkSessionId).
      // A session just started in the compose popup is here under its stub id.
      const ref = conversationRefInPath(path);
      const convId = deepLinkSessionId(path) ?? (ref && useInboxStore.getState().sessions[ref] ? ref : null);
      if (convId) {
        useInboxStore.getState().navigateToSession(convId, "deeplink");

        const cur = window.location.pathname;
        if (cur.startsWith("/inbox") || cur.startsWith("/conversation/")) {
          window.history.pushState(withInboxView({ inboxId: convId }), "", path);
          return;
        }
      }

      router.push(path);
    };

    // The policy (navigate / offer the handoff card / ignore) is
    // planDeepLinkArrival. The card is imported statically on purpose: an
    // offer is the only notice an auto handoff gets, and a lazy chunk that
    // failed to load (a dev server mid-reload, a renderer older than the
    // deployed build) dropped the link with no trace: the desktop came to
    // the front and nothing happened.
    onDeepLink((urls) => {
      for (const url of urls) {
        // codecast://install/<slug>: read the page's app info signed in and open the install sheet (installed-apps.md).
        const install = parseInstallDeepLink(url);
        if (install) {
          const apps = desktopApps();
          if (apps) void installFromDesktop(convex, apps, install.slug, install.gate);
          continue;
        }
        const arrival = planDeepLinkArrival(url, useInboxStore.getState().currentSessionId);
        if (arrival.kind === "navigate") goTo(arrival.path);
        else if (arrival.kind === "offer") showBrowserHandoffToast(arrival.path, goTo);
      }
    });

    const handleNavigate = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail && typeof detail === "object") {
        // The shell chose this window (lib/desktopApps): apply the path here
        // rather than asking it again, which could hand it straight back.
        if (detail.placed) runPlaced(() => goTo(detail.path, detail.tabId));
        else goTo(detail.path, detail.tabId);
      } else goTo(detail);
    };
    window.addEventListener("codecast-navigate", handleNavigate);

    // Electron's built-in updater emits real download progress + a "ready"
    // signal over IPC. Surface it directly when it fires (it's dead on macOS
    // 26, where the daemon path takes over instead).
    onUpdateStatus((s) => setIpc(s));

  }, [router]);

  // Tell the desktop shell what this window shows, so a banner click can land
  // in the window (and tab) already on the target and so the shell knows which
  // window hosts a live call. Main window: its tabs, with the inbox tab named
  // by the conversation it shows; detached window: its own URL.
  //
  // A browser tab reports too, with nothing to report it to: the record stays
  // local and is what tells notifyNative whether a banner's conversation is the
  // one already on screen (ct-49551).
  const location = useLocation();
  const surfaceSig = useInboxStore((st) => {
    const tabs = st.tabs.map((t) => `${t.id}=${t.path}`).join("|");
    return `${tabs}#${st.activeTabId ?? ""}#${st.currentSessionId ?? ""}#${st.call?.phase ?? ""}`;
  });
  useWatchEffect(() => {
    const st = useInboxStore.getState();
    const live = `${location.pathname}${location.search}`;
    const inboxFamily = (p: string) => p === "/inbox" || p.startsWith("/inbox?") || p.startsWith("/conversation/");
    const withSession = (p: string) =>
      inboxFamily(p) && st.currentSessionId ? `/conversation/${st.currentSessionId}` : p;
    // A satellite shows its own URL only. It hydrates the shared tabs too, and
    // reporting them told the shell the float was showing the main window's
    // channel, so a banner for that channel landed in the float.
    if (isDetachedTabWindow() || isSatelliteWindow() || st.tabs.length === 0 || !st.activeTabId) {
      reportDesktopWindowState({ active: withSession(live), open: [], inCall: inHuddle(st, walkie), live: liveCallHere() });
      return;
    }
    const open = st.tabs.map((t) => ({
      id: t.id,
      path: t.id === st.activeTabId ? withSession(t.path) : t.path,
    }));
    const activeTab = open.find((t) => t.id === st.activeTabId);
    reportDesktopWindowState({
      active: activeTab?.path ?? withSession(live),
      open,
      inCall: inHuddle(st, walkie),
      live: liveCallHere(),
    });
  }, [surfaceSig, location.pathname, location.search, liveHere]);

  // Desktop update detection: compare the running app version against the latest
  // published version (same-origin /api/desktop/latest). Poll on mount, on window
  // focus, and hourly — Squirrel's own check is dead on macOS 26, so this is the
  // only reliable signal that an update is waiting.
  useMountEffect(() => {
    if (!isDesktop()) return;
    let cancelled = false;
    const check = () => {
      checkDesktopUpdate().then((u) => {
        if (cancelled) return;
        setUpdate(u);
      });
    };
    check();
    const onFocus = () => check();
    window.addEventListener("focus", onFocus);
    const id = window.setInterval(check, 60 * 60 * 1000);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
      window.clearInterval(id);
    };
  });

  // A failed run (dead socket, sha mismatch, unreachable server) surfaces the
  // retry UI immediately — main.js aborts any wedged attempt on retry, so the
  // button always does real work now.
  const { ready, downloading, errored, updating, inProgress, showStalled } = updateCardState({
    status: ipc?.status,
    requested,
    stalled,
    known: update != null,
  });
  const latest = ipc?.version ?? update?.latest ?? (belowFloor ? floor ?? undefined : undefined);
  const current = update?.current ?? shellVersion;

  // Below the floor: start on our own, once per window per interval. The
  // daemon path quits and relaunches the app to apply, so the relaunched
  // window must not ask again at once — a swap that keeps failing would
  // otherwise restart the app on every boot.
  //
  // Never during a live call, in this window or any other (cl-137, 2026-10-05:
  // a desktop release raised the floor and restarted three people out of their
  // huddle). The ask waits for the call to end; liveAnywhere is a dep, so the
  // effect runs again the moment it does.
  useWatchEffect(() => {
    if (!belowFloor || !isAuthenticated || !shellVersion || liveAnywhere) return;
    const key = `codecast:floor-update-requested:${shellVersion}`;
    let last: number | null = null;
    try {
      const raw = window.localStorage.getItem(key);
      last = raw ? Number(raw) : null;
    } catch {}
    if (!floorRequestDue(Date.now(), last)) return;
    try {
      window.localStorage.setItem(key, String(Date.now()));
    } catch {}
    startUpdate();
  }, [belowFloor, isAuthenticated, shellVersion, liveAnywhere]);

  // Below the floor, a staged update installs without waiting for a click:
  // once no call is live anywhere in the app, and at a pause in typing.
  useWatchEffect(() => {
    const cancel = armFloorRestart({
      belowFloor,
      ready,
      live: liveAnywhere,
      stillLive: () => liveCallHere() || getDesktopWindowRole().anyLive,
      restart: restartForUpdate,
      whenQuiet: whenInputQuiet,
    });
    return cancel ?? undefined;
  }, [belowFloor, ready, liveAnywhere]);

  // "Stalled" means NO SIGN OF PROGRESS for 90s — not merely "slow". The timer
  // re-arms on every reported percent, so a big download over a cold CDN edge
  // that's genuinely moving (23%… 24%…) keeps its progress bar instead of being
  // branded "taking longer than usual" (which hid the bar and scared users
  // during the v1.1.84 rollout). The daemon fallback path reports no percent,
  // so for it this stays a plain 90s ceiling — past that, the update likely
  // failed (daemon down, download/verify error); surface that instead of a
  // frozen banner.
  useWatchEffect(() => {
    if (!inProgress) {
      setStalled(false);
      return;
    }
    const id = window.setTimeout(() => setStalled(true), 90_000);
    return () => window.clearTimeout(id);
  }, [inProgress, ipc?.percent, attempt]);


  // The banner sits over the composer, so it must never demand permanent
  // screen space: a download auto-collapses to a small pill after a few
  // seconds ("keep working" shouldn't cover where you work), while ready /
  // stalled re-expand once because they need a click. Manual expand during a
  // download sticks — the timer only arms on the download's state change.
  useWatchEffect(() => {
    if (ready || showStalled) {
      setMinimized(false);
      return;
    }
    if (!inProgress) return;
    const id = window.setTimeout(() => setMinimized(true), 6_000);
    return () => window.clearTimeout(id);
  }, [inProgress, ready, showStalled]);

  // Nothing to surface: no known update (and not mid-update or failed), or
  // this version was dismissed while idle.
  if (!belowFloor && !ready && !inProgress && !showStalled && (!update || update.latest === dismissedVersion)) return null;
  if (!latest) return null;

  if (minimized) {
    return (
      <div className="fixed bottom-4 left-4 z-[9998]">
        <button
          onClick={() => setMinimized(false)}
          aria-label="Show update status"
          className="relative flex items-center gap-2 overflow-hidden rounded-full border border-sol-cyan/30 bg-[color-mix(in_srgb,var(--sol-bg-alt)_95%,transparent)] px-3 py-1.5 shadow-lg shadow-sol-cyan/5 backdrop-blur-md transition-colors hover:border-sol-cyan/60"
        >
          {downloading && (
            <span
              className="absolute bottom-0 left-0 h-[2px] bg-sol-cyan transition-all duration-300"
              style={{ width: `${ipc?.percent ?? 0}%` }}
            />
          )}
          <span
            className={`h-1.5 w-1.5 flex-shrink-0 rounded-full ${
              showStalled ? "bg-sol-orange" : "animate-pulse bg-sol-cyan"
            }`}
          />
          <span className="text-meta text-sol-text-dim">
            {ready
              ? `v${latest} ready`
              : downloading && ipc?.percent != null
                ? `${ipc.percent}%`
                : `v${latest}`}
          </span>
        </button>
      </div>
    );
  }

  return (
    <div className="fixed bottom-4 left-4 z-[9998] w-80 max-w-[calc(100vw-2rem)]">
      <div className="relative overflow-hidden rounded-lg border border-sol-cyan/30 bg-[color-mix(in_srgb,var(--sol-bg-alt)_95%,transparent)] backdrop-blur-md shadow-lg shadow-sol-cyan/5">
        {/* Progress: real % when Electron's updater reports one, else an
            indeterminate sweep while the daemon works in the background. */}
        {downloading && (
          <div
            className="absolute bottom-0 left-0 h-[2px] bg-sol-cyan transition-all duration-300"
            style={{ width: `${ipc?.percent ?? 0}%` }}
          />
        )}
        {updating && !showStalled && (
          <div className="absolute bottom-0 left-0 h-[2px] w-1/4 bg-sol-cyan animate-[indeterminateBar_1.3s_ease-in-out_infinite]" />
        )}
        <div className="flex items-start gap-3 px-4 py-3">
          <div
            className={`mt-1 w-1.5 h-1.5 rounded-full flex-shrink-0 ${
              showStalled ? "bg-sol-orange" : "animate-pulse bg-sol-cyan"
            }`}
          />
          <div className="flex-1 min-w-0">
            {ready ? (
              <p className="text-xs text-sol-text">Codecast v{latest} is ready to install</p>
            ) : showStalled && belowFloor ? (
              <>
                <p className="text-xs text-sol-text">Codecast could not update on its own</p>
                <p className="mt-0.5 text-meta text-sol-text-dim">
                  v{current} no longer works with this version of Codecast. Run{" "}
                  <code className="rounded bg-sol-bg px-1 text-sol-text">cast desktop-update --force</code> in a
                  terminal, or{" "}
                  <a href="/download/mac" target="_blank" rel="noopener" className="text-sol-cyan hover:underline">
                    download v{latest}
                  </a>
                  .
                </p>
              </>
            ) : showStalled ? (
              <>
                <p className="text-xs text-sol-text">
                  {errored ? "Update failed" : "Update is taking longer than usual"}
                </p>
                <p className="mt-0.5 text-meta text-sol-text-dim">
                  {errored
                    ? "The download didn't complete — check your connection and try again."
                    : "If Codecast doesn’t restart shortly, quit and reopen it."}
                </p>
              </>
            ) : inProgress ? (
              <>
                <p className="text-xs text-sol-text">
                  {downloading ? `Downloading v${latest}` : `Updating to v${latest}`}
                  {downloading && ipc?.percent != null ? ` — ${ipc.percent}%` : "…"}
                </p>
                <p className="mt-0.5 text-meta text-sol-text-dim">
                  {downloading
                    ? "Keep working — we’ll prompt you to restart when it’s ready."
                    : "Downloading in the background — Codecast will restart on its own."}
                </p>
              </>
            ) : (
              <p className="text-xs text-sol-text">
                {belowFloor ? `Codecast v${latest} is required` : `Codecast v${latest} is available`}
                {current && (
                  <span className="text-sol-text-dim"> · you&rsquo;re on v{current}</span>
                )}
              </p>
            )}
          </div>
          <div className="flex flex-shrink-0 items-center gap-2">
            {ready && (
              <Button variant="cyan" size="xs" onClick={() => restartForUpdate()}>
                Restart now
              </Button>
            )}
            {showStalled && (
              <Button variant="cyan" size="xs" onClick={startUpdate}>
                Try again
              </Button>
            )}
            {!inProgress && !ready && (
              <>
                <Button variant="cyan" size="xs" onClick={startUpdate}>
                  Update now
                </Button>
                {!belowFloor && (
                  <button
                    onClick={() => setDismissedVersion(latest)}
                    className="text-meta text-sol-text-dim transition-colors hover:text-sol-text"
                  >
                    Later
                  </button>
                )}
              </>
            )}
            {(inProgress || ready || showStalled) && (
              <button
                onClick={() => setMinimized(true)}
                aria-label="Minimize update status"
                title="Minimize"
                className="-mr-1 flex h-5 w-5 items-center justify-center rounded text-sol-text-dim transition-colors hover:bg-sol-bg hover:text-sol-text"
              >
                <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                  <path d="M2 5h6" />
                </svg>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
