// Which conversations this window is showing right now. A tab that is not the
// active one stays mounted under display:none, so "its buttons are on screen"
// says nothing about whether anyone sees it: this reads the tabs instead.
// A split tab shows every pane of its layout, whichever has the focus, except
// where the stage itself draws fewer: a narrow window draws the focused pane
// alone, and a pane that takes the tab's width folds the others to rails.
import type { AppTab } from "../../store/inboxStore";
import { leavesOf, type StageLeaf } from "../../store/stageSplit";
import { inboxTabSessionId } from "../pathLabel";
import { stageLeafSession, stageRenderLayout, tabStageLayout } from "../stage";
import { tabSessionId } from "../tabTitle";

type Viewing = { tabs: readonly AppTab[]; activeTabId: string | null; currentSessionId: string | null; stageWide?: { tabId: string; leafId: string | null } | null };

const isInbox = (path: string | undefined) => (path ?? "").split("?")[0]!.startsWith("/inbox");

/** The conversation a pane path shows, in either spelling (/conversation/<id>, /inbox?s=<id>). */
const paneSession = (path: string | undefined, inboxFallback: string | null): string | null =>
  (path ? (stageLeafSession(path)?.sessionId ?? inboxTabSessionId(path)) : null) ?? (isInbox(path) ? inboxFallback : null);

function activeTab(s: Viewing): AppTab | undefined {
  return s.tabs.find((t) => t.id === s.activeTabId) ?? s.tabs[0];
}

/** The panes of a split tab that are drawn, as TabContent and StageSplitView draw them; null for a tab that is not split. */
function drawnPanes(tab: AppTab, s: Viewing, narrow: boolean): StageLeaf[] | null {
  if (!tabStageLayout(tab)) return null;
  const leaves = leavesOf(stageRenderLayout(tab, narrow));
  const wide = s.stageWide?.tabId === tab.id ? leaves.find((l) => l.id === s.stageWide?.leafId) : undefined;
  return wide ? [wide] : leaves;
}

/**
 * The conversations shown: every pane the active tab draws (a bare inbox shows
 * the focused one). A window with no tabs shows the focused one. The session
 * rail's highlight is not here: it marks a row, it shows no conversation.
 */
export function viewedConversationIds(s: Viewing, narrow: boolean): string[] {
  const tab = activeTab(s);
  if (!tab) return s.currentSessionId ? [s.currentSessionId] : [];
  const panes = drawnPanes(tab, s, narrow);
  const ids: Array<string | null> = panes
    ? panes.map((l) => paneSession(l.path, s.currentSessionId))
    : [tabSessionId(tab) ?? (isInbox(tab.path) ? s.currentSessionId : null)];
  return [...new Set(ids.filter((id): id is string => !!id))];
}

/**
 * The conversation the person is in: the focused pane's of the tab shown,
 * falling back to the focused session when that pane is an inbox. Null when
 * none is open.
 */
export function focusedConversationId(s: Viewing & { tabs: readonly AppTab[] }): string | null {
  const tab = activeTab(s);
  if (!tab) return s.currentSessionId;
  const layout = tabStageLayout(tab);
  if (!layout) return tabSessionId(tab) ?? (isInbox(tab.path) ? s.currentSessionId : null);
  const leaf = leavesOf(layout).find((l) => l.id === tab.focusedLeafId);
  return leaf ? paneSession(leaf.path, s.currentSessionId) : s.currentSessionId;
}
