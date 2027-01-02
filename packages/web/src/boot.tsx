import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router";
import { initAnalytics, reportRecoverableRenderError, setRegulatedData, setTelemetryOptOut, setupErrorToasts } from "../lib/analytics";
import { watchRegulatedData } from "../lib/regulatedData";
import { watchTelemetryOptOut } from "../lib/telemetryOptOutWatch";
import { initGoogleAds } from "../lib/googleAds";
import { armChunkReloadGuardReset, installStaleChunkReload } from "../lib/chunkReloadGuard";
import { installIdleAnimationPause, isDesktop } from "../lib/desktop";
import { hasStoredAuthToken } from "../lib/localAuth";
import { createReloadWhenAway, IDLE_RELOAD_MS, serviceWorkerHooks } from "@platform/update-prompt";
import { App } from "./App";
import { useInboxStore } from "../store/inboxStore";
import { inHuddle } from "../lib/calls/huddlePresence";
import { holdReloadsWhile, liveCallChanged, liveCallHere } from "../lib/calls/liveCall";
// Registers the session row entrance an undo of a hide plays (undo/onRevert).
import "../store/undoActions";
import { recordUndoOnlyWhereReachable } from "../hooks/useUndoUnreachable";
import { stashSlackReturn } from "../lib/slackReturn";

// Before anything mounts: a Slack OAuth return carries ?code=, which the auth
// provider would otherwise redeem as its own and sign the person out.
stashSlackReturn();

// This window records undo history only while something mounted can reach it
// (useUndoWalk): a page or window with no way back records nothing.
recordUndoOnlyWhereReachable();

// Everything here used to live in main.tsx, which is now a stub that loads this
// module dynamically — see main.tsx for why (the desktop hand-off must be able
// to skip the app entirely). Nothing else about the boot sequence changed.

// Which build a driver is attached to (`cast app doctor`). Stamped by the
// vite define in vite.config.ts; without it an agent cannot tell a stale
// bundle from the tree it just edited.
(window as any).__CODECAST_BUILD = __CODECAST_BUILD__;

setupErrorToasts();
// A stale hashed chunk (JS or CSS) whose preload fails outside a React
// boundary: reload onto the current build rather than leaving a dead tab.
// A connected huddle holds every reload and restart nobody asked for
// (lib/calls/liveCall). Registered before anything can reload.
holdReloadsWhile(() => inHuddle(useInboxStore.getState()));
useInboxStore.subscribe((st, prev) => {
  if (inHuddle(st) !== inHuddle(prev)) liveCallChanged();
});
installStaleChunkReload();
// Stop compositing infinite animations while the desktop window is backgrounded.
installIdleAnimationPause();

// StrictMode is a development aid: in dev it renders every component body
// twice and double-runs effects, which measured at ~40% of all render time on
// local. It stays on for browsers (where people debug), and off inside the
// desktop shell, where local is a daily driver, not a debugger — the desktop
// pointed at local should feel like the product. Prod builds strip the
// double-invoke anyway, so this changes nothing there.
// Dev-only: React 19 captures an Error() per created element for "owner
// stacks" (jsxDEV), until a 10k-per-render cap after which it reuses a shared
// sentinel. V8's stack capture costs O(live stack depth) whatever
// Error.stackTraceLimit says, and React's render stack is deep: measured ~60ms
// of pure element creation per ConversationView pass (2.9s of a 3s session
// switch on local). Pinning the counter at the cap makes every element take
// React's own cheap path. Only dev warnings lose the owner stack; set
// localStorage cc_owner_stacks=1 when you need them.
if (import.meta.env.DEV && localStorage.getItem("cc_owner_stacks") !== "1") {
  const internals = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  if (internals && "recentlyCreatedOwnerStacks" in internals) {
    Object.defineProperty(internals, "recentlyCreatedOwnerStacks", { get: () => 1e4, set() {}, configurable: true });
  }
}

const app = (
  <BrowserRouter>
    <App />
  </BrowserRouter>
);
ReactDOM.createRoot(document.getElementById("root")!, {
  // A render that threw and that React re-ran successfully. React's default
  // handler rethrows a wrapper whose message is only the error code, with the
  // real failure hidden in `cause` — that is where "Uncaught: Minified React
  // error #520" came from. Take the callback so the report names the throw.
  onRecoverableError: reportRecoverableRenderError,
}).render(
  isDesktop() ? app : <React.StrictMode>{app}</React.StrictMode>
);

const entryPath = window.location.pathname;
if (hasStoredAuthToken() && (entryPath === "/inbox" || entryPath.startsWith("/conversation/"))) {
  setTimeout(() => { void import("@/app/inbox/page"); }, 0);
}

// Defer non-critical work until after first paint. The timeout is load-bearing:
// Chrome starves idle callbacks entirely in hidden/occluded windows, and the
// desktop app often boots minimized — without it, everything deferred here
// (analytics, the offline-shell registration, route warmup) never runs until
// the window is first focused.
const idle: (cb: () => void) => void =
  typeof window !== "undefined" && (window as any).requestIdleCallback
    ? (cb) => (window as any).requestIdleCallback(cb, { timeout: 15_000 })
    : (cb) => setTimeout(cb, 1);

// Not deferred: a team holding regulated health data must quiet the analytics
// vendors before anything is sent (lib/analytics.ts setRegulatedData).
watchRegulatedData(setRegulatedData);
// The same off path for a person's own opt-out (users.telemetry_opt_out). The
// browser also remembers it (lib/telemetryOptOut), so a load before the user
// row arrives, or before sign-in, already starts quiet.
watchTelemetryOptOut(setTelemetryOptOut);
idle(() => void initAnalytics().catch(() => {}));

// NOT deferred like the line above. Google reads the ad click id off the
// current URL when its script executes, so the fetch has to start while the
// visitor is still on the landing URL — an idle callback can land after the
// router has already replaced it. The script itself is async, so starting it
// here costs a dataLayer push and an appended tag, nothing blocking. No-ops
// entirely unless VITE_GOOGLE_ADS_SEND_TO is configured.
initGoogleAds();

// Install the offline app shell (service worker precache) once the app is
// interactive. First visit installs it in the background; every later boot —
// including fully offline desktop launches — serves the shell from it.
// Only for app users (signed in, or the desktop shell): the precache pulls the
// whole bundle, which anonymous share-link visitors shouldn't pay for.
// No-op in dev (vite-plugin-pwa only emits the worker on build).
idle(() => {
  if (!hasStoredAuthToken() && !isDesktop()) return;
  import("virtual:pwa-register")
    .then(({ registerSW }) =>
      registerSW({
        immediate: true,
        // Browsers only look for a new sw.js on navigation (or every 24h),
        // and the desktop window stays open for days without navigating, so
        // the hooks poll for a new worker (skipWaiting+clientsClaim) every
        // fifteen minutes; any stale lazy-chunk fetch after the swap is healed
        // by the chunk reload guard in ErrorBoundary. They also replace
        // autoUpdate's hard reload of every open window (which blinked
        // whichever one the user was looking at, and reset the palette popup
        // mid-compose) with a reload when the window is next hidden, never
        // during a call. A browser tab also reloads after a few minutes
        // untouched. A desktop window waits an hour: web deploys land every
        // few minutes, and a short wait reloaded windows people were reading,
        // but one left in view kept old code, and its old queries, for a day
        // (2027-01-01). A window
        // that is always in use also gets lib/updatePrompt's card, but only
        // for a release that asked for it or an update a day old.
        ...serviceWorkerHooks(() => {
          void import("../lib/updatePrompt").then((m) => m.noteUpdateWaiting()).catch(() => {});
        }, { reloadWhenAway: createReloadWhenAway(undefined, undefined, { busy: liveCallHere, idleMs: isDesktop() ? 60 * 60 * 1000 : IDLE_RELOAD_MS }) }),
      })
    )
    .catch(() => {});
});

// If this load stays up (no immediate chunk re-crash), clear the auto-reload
// guard so a future stale-chunk crash in this tab can recover on its own.
armChunkReloadGuardReset();

// Warm the cache for the most-visited app routes so the first navigation
// (or direct landing) doesn't pay a chunk-fetch waterfall. Only for app users,
// the same gate as the offline shell above: a signed-out reader of the blog,
// pricing, a profile or a share link never enters the app, and a list of
// "marketing paths" to exempt went stale every time a public page was added.
idle(() => {
  if (!hasStoredAuthToken() && !isDesktop()) return;
  void import("@/app/inbox/page");
  void import("@/app/team/activity/page");
  // The decision stepper opens on every inbox question card's click: it must
  // open instantly, so it warms with the hot set even in dev.
  void import("@/app/decisions/page");
  // Ctrl+N paints the compose backdrop at once, so the composer's module must
  // already be held when the key lands (see lib/composeViewLoader).
  void import("../lib/composeViewLoader").then((module) => module.loadComposeView());
  // Then every other shell route (prod only — in dev this would make Vite
  // transform the whole app at boot). Wait until the window is hidden or has
  // been open for a minute so startup and the first interaction stay clear.
  // Warming still precedes the service worker's first 15-minute update.
  if (import.meta.env.PROD) {
    void import("../lib/tabLazyPages")
      .then((module) => module.scheduleTabRouteWarmup())
      .catch(() => {});
  }
});
