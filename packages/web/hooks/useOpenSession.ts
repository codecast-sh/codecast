import { useCallback } from "react";
import { useRouter, usePathname } from "next/navigation";
import { useLocation } from "react-router";
import { useInboxStore, isSessionHidden } from "../store/inboxStore";
import { isInboxSessionView, resolveSessionSelectKind } from "../lib/inboxRouting";
import { openSessionInFocusedPane, requestStagePlacement, sessionPanePath } from "../lib/stage";
import { isNonTabRoute } from "../lib/tabRoutes";
import { returnToLatest } from "../lib/composerControl";
import { pendingOpenTarget } from "../lib/openIntent";

// The one way to open a session from wherever the user is standing — the rail
// click, the Ctrl+Tab switcher, Ctrl+I/Ctrl+P jumps and the recents menu all
// go through here. On the inbox the session takes the stage in place; on every
// other surface "open" means leave for the inbox with the session current
// (there is no side-panel conversation any more — sidePanelSessionId is only
// the rail's highlight pointer, so writing it opens nothing).
export function useOpenSession(): (id: string) => void {
  const router = useRouter();
  const pathname = usePathname();
  // Settings reads the REAL browser URL — usePathname can report the carried
  // tab path (same distinction DashboardLayout draws).
  const routerLocation = useLocation();
  const inboxSource = useInboxStore((s) => s.currentConversation?.source);
  // In place only inside the tab shell: on a route outside it (the simple
  // lane, the standalone /r pages) usePathname still reports the active tab,
  // and writing the store's pointer there opens nothing on screen.
  const isOnInboxPage = !isNonTabRoute(routerLocation.pathname) && isInboxSessionView(pathname, inboxSource);
  const isOnSettingsPage = routerLocation.pathname.startsWith("/settings");
  const kind = resolveSessionSelectKind({ isOnSettingsPage, isOnInboxPage });

  const openInPlace = useCallback((id: string) => {
    const store = useInboxStore.getState();
    const sess = store.sessions[id];
    // The session is already the one on stage, and this is a plain click (a
    // Cmd- or Option-click opens it elsewhere instead). Re-pointing at it
    // changes nothing on screen, so the click answers by taking the person to
    // its latest turn and its composer (ct-106877).
    const alreadyOpen =
      !store.showMySessions &&
      !store.pendingNavigateId &&
      (store.viewingDismissedId ?? store.currentSessionId) === id &&
      pendingOpenTarget() === null;
    if (sess?.forked_from) {
      store.navigateToSession(id);
      if (store.showMySessions) store.setShowMySessions(false);
      return;
    }
    if (sess) {
      if (isSessionHidden(sess)) {
        store.setViewingDismissedId(id);
      } else {
        store.setCurrentSession(id);
      }
      if (store.showMySessions) store.setShowMySessions(false);
    } else {
      store.requestNavigate(id, { showMySessions: false });
    }
    // The pointer above keeps the rail's highlight; a focused conversation
    // pane needs its own path moved to show the session. Only when the open
    // landed here: a Cmd-click diverts it to a background tab and the pointer
    // stays put, and so must the pane.
    const after = useInboxStore.getState();
    if ([after.currentSessionId, after.viewingDismissedId, after.pendingNavigateId].includes(id)) {
      openSessionInFocusedPane(id);
    }
    if (alreadyOpen) returnToLatest();
  }, []);

  // Leave the current page and open the session in the inbox. Routes through
  // navigateToSession so forks/dismissed/pending all resolve correctly.
  const leaveAndOpen = useCallback((id: string) => {
    const store = useInboxStore.getState();
    // A SPLIT stage makes "open this session" ambiguous — which pane? Offer
    // the pane picker with the conversation as the payload; the session opens
    // as a pane right where the user points. Un-split stages keep the direct
    // path: the conversation takes the stage.
    if (requestStagePlacement(sessionPanePath(id), store.sessions[id]?.title ?? undefined)) return;
    store.navigateToSession(id);
    // The inbox carrying the session: the tab's own spelling of "this
    // session, in the inbox" (stampedTabPath), and the mark by which the
    // recents rail knows this push is the session's visit rather than a
    // visit to the Inbox page (tabNavigate).
    router.push(`/inbox?s=${id}`);
  }, [router]);

  return kind === "leave" ? leaveAndOpen : openInPlace;
}
