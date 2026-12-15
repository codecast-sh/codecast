"use client";

import { useLocation } from "react-router";
import { useChatUnread } from "../hooks/useChatSync";
import { useWatchEffect } from "../hooks/useWatchEffect";
import { PANE_EMBED, appDocumentTitle } from "../lib/browserPane";
import { useInboxStore } from "../store/inboxStore";
import { pageTitleParts } from "../lib/pageTitle";

// The window title's one writer, as a leaf: the title moves with every
// session switch and every mention, and that must not re-render the shell.
// A navigation inside a tab (tabNavigate) writes the browser history
// directly, and react-router's location does not hear it; the active tab's
// path wakes this, so the render sees the address the window shows.
export function WindowTitle() {
  const routerLocation = useLocation();
  useInboxStore((s) => s.tabs.find((t) => t.id === s.activeTabId)?.path);
  useWindowTitle(typeof window === "undefined" ? routerLocation.pathname + routerLocation.search : window.location.pathname + window.location.search);
  return null;
}

// The window's OS title: the surface, then the specific thing it shows,
// "Codecast Chat | design", "Codecast Inbox | Fix the auth race". Window
// switchers (Mission Control, the Window menu, AltTab) list windows by this
// title, so the main window and every popped out one name what they show.
// One writer for the whole title: a second writer re-asserting its own part
// on a timer is how the title used to flicker between two names.
//
// Unread mentions lead it. Only mentions: an unread COUNT turns every busy
// afternoon into a number that never reaches zero, and being named is the one
// thing worth interrupting a different app for.
function useWindowTitle(path: string) {
  const { mentions } = useChatUnread();
  const title = useInboxStore((s) => {
    const { surface, thing: rest } = pageTitleParts(path, s);
    return appDocumentTitle(surface, rest, PANE_EMBED);
  });
  useWatchEffect(() => {
    const lead = PANE_EMBED ? 0 : mentions;
    const next = lead > 0 ? `(${lead}) ${title}` : title;
    if (document.title !== next) document.title = next;
  }, [title, mentions]);
}
