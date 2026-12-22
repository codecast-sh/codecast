// Which conversations this window is showing right now. A tab that is not the
// active one stays mounted under display:none, so "its buttons are on screen"
// says nothing about whether anyone sees it: this reads the tabs instead.
// A split tab shows every pane of its layout, whichever has the focus.
import type { AppTab } from "../../store/inboxStore";
import { leavesOf } from "../../store/stageSplit";
import { inboxTabSessionId } from "../pathLabel";
import { stageLeafSession } from "../stage";
import { tabSessionId } from "../tabTitle";

type Viewing = { tabs: readonly AppTab[]; activeTabId: string | null; currentSessionId: string | null };

const isInbox = (path: string | undefined) => (path ?? "").split("?")[0]!.startsWith("/inbox");

/** The conversation a pane path shows, in either spelling (/conversation/<id>, /inbox?s=<id>). */
const paneSession = (path: string | undefined, inboxFallback: string | null): string | null =>
  (path ? (stageLeafSession(path)?.sessionId ?? inboxTabSessionId(path)) : null) ?? (isInbox(path) ? inboxFallback : null);

function activeTab(s: Viewing): AppTab | undefined {
  return s.tabs.find((t) => t.id === s.activeTabId) ?? s.tabs[0];
}

/**
 * The conversations shown: every pane of the active tab (a bare inbox shows
 * the focused one). A window with no tabs shows the focused one. The session
 * rail's highlight is not here: it marks a row, it shows no conversation.
 */
export function viewedConversationIds(s: Viewing): string[] {
  const tab = activeTab(s);
  if (!tab) return s.currentSessionId ? [s.currentSessionId] : [];
  const ids: Array<string | null> = tab.layout
    ? leavesOf(tab.layout).map((l) => paneSession(l.path, s.currentSessionId))
    : [tabSessionId(tab) ?? (isInbox(tab.path) ? s.currentSessionId : null)];
  return [...new Set(ids.filter((id): id is string => !!id))];
}

/**
 * The conversation the person is in: the focused pane's, falling back to the
 * focused session when that pane is an inbox. Null when none is open.
 */
export function focusedConversationId(s: Viewing & { tabs: readonly AppTab[] }): string | null {
  const tab = activeTab(s);
  if (!tab?.layout) return s.currentSessionId;
  const leaf = leavesOf(tab.layout).find((l) => l.id === tab.focusedLeafId);
  return leaf ? paneSession(leaf.path, s.currentSessionId) : s.currentSessionId;
}
