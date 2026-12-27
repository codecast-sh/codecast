// Modifier clicks on in-app objects — the browser's tab gestures, applied to
// the app's own tab strip, to detached windows, and to the split stage.
//
//   Cmd/Ctrl-click, middle-click   → new in-app tab, opened in the BACKGROUND
//                                    and mounted hidden so it is warm on switch
//   Cmd/Ctrl-Shift-click           → detached OS window
//   Shift-click                    → a new pane on the stage (lib/stage)
//   Option/Alt-click               → nothing (stopped: the browser would
//                                    download the link target)
//
// The tab and window gestures are DESKTOP ONLY: on the web the browser keeps
// its own Cmd-click (a real browser tab), by decision; the shell has no browser
// tabs, so the app's tab strip and OS windows take that role. The pane gesture
// runs everywhere, in place of the browser's Shift-click (a new window).
//
// Object links reach navigation through a handful of chokepoints, not through
// their hundreds of call sites: anchors rendered by the `Link` shim, the
// `useRouter().push` shim, and the store's session actions (navigateToSession
// and friends). So instead of teaching every row about modifiers, a window
// CAPTURE listener records the modifiers of the click being dispatched right
// now, and each chokepoint asks `divertNavigation(path)` — "was this click a
// Cmd-click? then open the path over there and tell me to stand down". Anchors
// are resolved in the capture listener itself, because their path is on the
// element and the browser's own default (open in a new browser window, which
// the desktop shell forwards to the system browser) must be stopped.
//
// The intent lives exactly as long as the click's synchronous dispatch: it is
// consumed by the first navigation that claims it, and cleared on the next
// macrotask no matter what. A handler that navigates twice (navigateToSession
// then router.push("/inbox")) opens ONE tab: the second call sees the intent
// already consumed and is swallowed, so nothing moves in the current view.

import { useInboxStore } from "../store/inboxStore";
import { borrowsTabShell, bridge, isDesktop, isDetachedTabWindow } from "./desktop";
import { routeElsewhere } from "./desktopApps";
import { appPathOf } from "./browserPane";
import { pathLabel, conversationTabPath, inboxTabSessionId } from "./pathLabel";
import { settingsSectionForPath } from "./settingsSections";
import { routerNavigate } from "./tabRoutes";
import { interceptSettingsNav, isNonTabRoute, shouldUseTabRouting, tabNavigate } from "../src/compat/tabRouting";

// The stage (lib/stage.ts) is web only: it carries the pane UI and, through it,
// every route page. The shared store imports this module, and the native app
// bundles the store, so this module must not import the stage. The stage
// registers its opener when it loads; a bundle without a stage falls back to
// navigating, which is what "open beside" means on a screen with one pane.
let splitOpener: ((path: string) => boolean) | null = null;
export function registerSplitOpener(open: (path: string) => boolean): void {
  splitOpener = open;
}
// A plain open from a pinned pane goes beside it (lib/stage openInPinnedStage).
let pinnedOpener: ((path: string) => boolean) | null = null;
export function registerPinnedOpener(open: (path: string) => boolean): void {
  pinnedOpener = open;
}

export type OpenTarget = "tab" | "window" | "split";

type Intent =
  | { kind: "none" }
  // A modified click is being dispatched; nothing has claimed it yet.
  | { kind: "pending"; target: OpenTarget }
  // A navigation already opened the target; later ones stand down.
  | { kind: "consumed" };

let intent: Intent = { kind: "none" };
let clearTimer: ReturnType<typeof setTimeout> | null = null;

/** Where a click with these modifiers wants to open, or null for a plain click. */
export function openTargetForClick(e: {
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  button?: number;
}): OpenTarget | null {
  if (e.button !== undefined && e.button !== 0 && e.button !== 1) return null;
  if (e.altKey) return null;
  if (e.button === 1) return "tab";
  if (e.metaKey || e.ctrlKey) return e.shiftKey ? "window" : "tab";
  return e.shiftKey ? "split" : null;
}

/** Arm the intent for the click being dispatched now. Cleared on the next
 *  macrotask — after React's synchronous handlers and any effects it flushes
 *  for a discrete event have run. */
export function beginClickIntent(target: OpenTarget): void {
  intent = { kind: "pending", target };
  if (clearTimer) clearTimeout(clearTimer);
  clearTimer = setTimeout(endClickIntent, 0);
}

export function endClickIntent(): void {
  intent = { kind: "none" };
  if (clearTimer) { clearTimeout(clearTimer); clearTimer = null; }
}

/** The armed target, if this click is a modified click nobody has claimed. */
export function pendingOpenTarget(): OpenTarget | null {
  return intent.kind === "pending" ? intent.target : null;
}

/**
 * Called by a navigation chokepoint with the path it is about to open. Returns
 * true when the caller must NOT navigate: this call claimed a pending modified
 * click (the path opens in a tab / window instead), an earlier call in the
 * same click already did, or the path belongs to another desktop window (the
 * Chat or Work window, or the main window from inside one — lib/desktopApps)
 * and has been handed to the shell.
 *
 * `openable: false` marks a navigation that only canonicalizes the current URL
 * (router.replace) — it never claims the intent, but still stands down once
 * a sibling navigation has claimed it (its page never became current).
 */
export function divertNavigation(path: string, opts?: { openable?: boolean }): boolean {
  if (intent.kind === "consumed") return true;
  if (opts?.openable === false) return false;
  if (intent.kind === "pending") {
    const target = intent.target;
    intent = { kind: "consumed" };
    openIn(target, path);
    return true;
  }
  if (!routeElsewhere(path)) return false;
  // Handed to another window: sibling navigations in this same click
  // (navigateToSession then router.push) stand down exactly as they do for a
  // claimed modified click, so the view here never moves at all.
  intent = { kind: "consumed" };
  if (clearTimer) clearTimeout(clearTimer);
  clearTimer = setTimeout(endClickIntent, 0);
  return true;
}

/** Session chokepoints (navigateToSession & co) resolve their id to the path a
 *  session tab holds. Returns true when the caller must stand down. */
export function divertSessionOpen(sessionId: string, opts?: { messageId?: string | null }): boolean {
  if (intent.kind === "consumed") return true;
  // A detached window loads its URL for real, so a message target rides the
  // universal /conversation/<id>#msg-<id> form and lands on the message. A tab
  // pane can't (its route is the inbox), so it opens on the session's tail.
  // A plain click computes the inbox form too: the rule below may still hand
  // the session to the main window from inside the Chat or Work window.
  const path = intent.kind === "pending" && intent.target === "window" && opts?.messageId
    ? `/conversation/${sessionId}#msg-${opts.messageId}`
    : `/inbox?s=${sessionId}`;
  return divertNavigation(path);
}

// Tabs opened in the background this window lifetime, still unvisited. TabContent
// mounts these hidden (a background tab is otherwise a cold shell until first
// shown), and forgets one the moment it is switched to. Deliberately NOT
// persisted: tabs restored at boot must not all mount at once.
const prewarmTabIds: Set<string> = ((globalThis as any).__codecastPrewarmTabs ??= new Set());
export function isPrewarmTab(id: string): boolean { return prewarmTabIds.has(id); }
export function clearPrewarmTab(id: string): void { prewarmTabIds.delete(id); }

/** Open `path` in a background in-app tab, beside the stage, or in a detached window. */
export function openIn(target: OpenTarget, path: string): void {
  // A tab or a pane is a place in THIS window; a path another window owns
  // goes there instead (a Cmd-click on a channel while the Chat window is
  // up raises it). A window breakout is the shell's own decision below: on a
  // build with app windows, a chat or work path breaks out AS that window.
  if (target !== "window" && routeElsewhere(path)) return;
  if (target === "split") {
    // Same microtask hop as the tab case (below): the intent may be claimed
    // from inside a store action's draft. When the stage can't take a pane
    // (narrow window, pane cap, a route with no pane form) the click still
    // means "go there": navigate the tab instead of dropping the gesture.
    queueMicrotask(() => {
      if (!(splitOpener?.(path) ?? false)) goHere(path);
    });
    return;
  }
  if (target === "tab" && shouldUseTabRouting(path)) {
    const tabPath = conversationTabPath(path);
    const store = useInboxStore.getState();
    // The intent may be claimed from inside a store action's draft (the
    // session chokepoints). A nested action there would commit against the
    // pre-action state and be overwritten when the outer action lands, so the
    // open runs on the microtask after it — before any paint either way.
    queueMicrotask(() => {
      const id = store.openTab({
        path: tabPath,
        title: pathLabel(tabPath),
        sessionId: inboxTabSessionId(tabPath) ?? undefined,
        makeActive: false,
      });
      if (id) prewarmTabIds.add(id);
    });
    return;
  }
  // A window: the desktop breakout. The browser's own new tab is the fallback
  // for an older shell without the verb, and for a Cmd-click with no tab shell
  // to open into (a detached window, a route outside the shell).
  const detach = bridge("detachTab");
  if (detach) { void detach(path); return; }
  window.open(path, "_blank");
}

/** Plain navigation to an in-app path from outside a Link: the tab routes it
 *  when the shell can, a settings section opens its modal, anything else is a
 *  real page load. */
/**
 * The in-app path an href names, or null when it leaves the app. A relative
 * route is ours; so is a full codecast URL for a route inside the shell
 * (https://codecast.sh/org?proposal=op-19), where a new tab would be the
 * system browser on desktop. Marketing and public pages stay ordinary links.
 */
export function inAppPath(href: string | null | undefined): string | null {
  if (typeof href !== "string") return null;
  if (href.startsWith("/") && !href.startsWith("//")) return href;
  const path = appPathOf(href);
  return path && !isNonTabRoute(path) ? path : null;
}

export function navigateHere(path: string): void {
  if (divertNavigation(path)) return;
  if (pinnedOpener?.(path)) return;
  goHere(path);
}

/**
 * Navigate in this window, past the intent checks.
 *
 * The split fallback cannot go through `navigateHere`: by the time its
 * microtask runs, the click has been marked consumed, so `divertNavigation`
 * answers "already handled" and the navigation is dropped. A Shift-click on
 * a stage too narrow to split then did nothing at all.
 */
function goHere(path: string): void {
  const settings = interceptSettingsNav(path);
  if (settings) {
    // The query a settings link carried, for the panel that reads it (as the Link shim does).
    if (settings.carryUrl) routerNavigate(settings.carryUrl, "replace", window.history.state);
    return;
  }
  // A detached window has no tab of its own; tabNavigate moves its router instead.
  if (shouldUseTabRouting(path) || (borrowsTabShell() && !isNonTabRoute(path))) tabNavigate(path, "push");
  else window.location.assign(path);
}

/** Break a tab out into its own OS window: the window loads the tab's path and
 *  the tab leaves this strip — a move, not a copy (the last tab stays, since a
 *  window with no tab is unrenderable). False when the shell lacks the verb. */
export function detachTab(tab: { id: string; path: string }): boolean {
  const fn = bridge("detachTab");
  if (!fn) return false;
  void fn(tab.path);
  const state = useInboxStore.getState();
  if (state.tabs.length > 1) state.closeTab(tab.id);
  return true;
}

/** Pop the current view out (Cmd+Shift+N / File › New Window): the active tab in a
 *  windowed shell, or the page itself in a detached window, which has no strip. */
export function detachCurrentView(): boolean {
  if (isDetachedTabWindow()) {
    const fn = bridge("detachTab");
    if (!fn) return false;
    void fn(window.location.pathname + window.location.search + window.location.hash);
    return true;
  }
  const state = useInboxStore.getState();
  const tab = state.tabs.find((t) => t.id === state.activeTabId);
  return tab ? detachTab(tab) : false;
}

/** An anchor's href as an in-app path, or null when the browser should keep
 *  the click: external, hash-only, explicitly targeted, downloads. */
export function anchorAppPath(a: HTMLAnchorElement): string | null {
  const href = a.getAttribute("href");
  if (!href || href.startsWith("#") || href.startsWith("//")) return null;
  if (a.target && a.target !== "_self") return null;
  if (a.hasAttribute("download")) return null;
  if (href.startsWith("/")) return href;
  // Absolute URL on this app (entity links are sometimes rendered full).
  return appPathOf(href);
}

/** Marks a subtree whose modifier clicks are its own gesture (a filter chip's
 *  Option-click excludes). Without it, a navigation the gesture causes as a
 *  side effect (focus moving off a session the filter just hid) claims the
 *  armed intent and opens a pane nobody asked for. */
export const OWNS_MODIFIER_CLICK = { "data-owns-modifier-click": "" } as const;

function onCaptureClick(e: MouseEvent): void {
  const target = openTargetForClick(e);
  if (!target) {
    // Option-click is no gesture of ours, and the browser's own downloads the
    // link target: on an in-app link it does nothing.
    const a = e.altKey ? ((e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null) : null;
    if (a && anchorAppPath(a) && !(e.target as Element).closest?.("[data-owns-modifier-click]")) e.preventDefault();
    return;
  }
  if (target !== "split" && !isDesktop()) return; // the browser's own tab gestures

  const el = e.target as Element | null;
  if (el?.closest?.("[data-owns-modifier-click]")) return;
  const a = el?.closest?.("a[href]") as HTMLAnchorElement | null;
  const path = a ? anchorAppPath(a) : null;
  if (a && !path) return; // the browser's link to keep (external, _blank…)
  beginClickIntent(target);
  if (!path) return; // a row/button: its handler's navigation claims the intent
  // Routes outside the shell (settings, marketing) have no tab to open into;
  // let the browser handle those the way it always did.
  if (target !== "window" && isNonTabRoute(path)) { endClickIntent(); return; }
  e.preventDefault();
  divertNavigation(path);
}

/** Follow a plain click on an in-app link that nobody handled.
 *
 *  Left alone, the browser loads the href as a page and reloads the whole app.
 *  Two kinds of link end up here:
 *
 *  - A raw `<a href="/…">` with no handler of its own (a session's name on a
 *    chat message was one). A page the shell can show opens in the app, in
 *    whichever window owns it, and a settings section opens its modal; a page
 *    outside the shell stays the browser's to load.
 *  - A link redrawn away before its handler ran. React handles a click in two
 *    listeners on its root, capture then bubble, and a store write in the first
 *    redraws the page before the second. A click on a link in an unfocused pane
 *    is one: the pane takes focus on the way down (StageSplitView), and in a
 *    busy conversation that redraw replaces the link, or only the icon or label
 *    pressed inside it. React finds no handler from an element it has removed.
 *
 *  This runs after React. The link comes from the event's path, which keeps the
 *  ancestors the click started with; a removed target may no longer have them.
 *  Inside an editor a click on a link places the caret, so it is left alone. */
function onUnhandledLinkClick(e: MouseEvent): void {
  if (e.defaultPrevented || e.button !== 0 || e.altKey || openTargetForClick(e)) return;
  const a = e.composedPath().find((n) => n instanceof Element && n.matches("a[href]")) as HTMLAnchorElement | undefined;
  const path = a && !a.isContentEditable ? anchorAppPath(a) : null;
  if (!path) return; // no link, or the browser's to keep (external, _blank…)
  const redrawn = (e.target as Node | null)?.isConnected === false;
  if (!redrawn && isNonTabRoute(path) && !settingsSectionForPath(path)) return;
  e.preventDefault();
  navigateHere(path);
}

/** Install for the window (DashboardLayout mounts it). Reference-counted, so
 *  a second shell mount (HMR, a nested layout) never doubles the listener.
 *  Returns the uninstaller. */
let installs = 0;
export function installOpenIntent(): () => void {
  // Capture phase, on window: runs before React's root listener, so the
  // intent is armed before any handler and the browser default is stopped
  // before RRLink or the desktop shell can act on a modified anchor click.
  if (installs++ === 0) {
    window.addEventListener("click", onCaptureClick, true);
    window.addEventListener("auxclick", onCaptureClick, true);
    // Bubble phase, on window: after React's root listener has had the click.
    window.addEventListener("click", onUnhandledLinkClick);
  }
  return () => {
    if (--installs > 0) return;
    window.removeEventListener("click", onCaptureClick, true);
    window.removeEventListener("auxclick", onCaptureClick, true);
    window.removeEventListener("click", onUnhandledLinkClick);
    endClickIntent();
  };
}
