// Which conversations this window is showing right now. A tab that is not the
// active one stays mounted under display:none, so "its buttons are on screen"
// says nothing about whether anyone sees it: this reads the tabs instead.
import type { AppTab } from "../../store/inboxStore";
import { tabSessionId } from "../tabTitle";

type Viewing = { tabs: readonly AppTab[]; activeTabId: string | null; sidePanelSessionId: string | null; currentSessionId: string | null };

/**
 * The conversations shown: the active tab's (a bare inbox shows the focused
 * one), and the side panel's. A window with no tabs shows the focused one.
 */
export function viewedConversationIds(s: Viewing): string[] {
  const tab = s.tabs.find((t) => t.id === s.activeTabId) ?? s.tabs[0];
  const ids: Array<string | null> = [s.sidePanelSessionId];
  if (!tab) ids.push(s.currentSessionId);
  else ids.push(tabSessionId(tab) ?? ((tab.path ?? "").split("?")[0]!.startsWith("/inbox") ? s.currentSessionId : null));
  return [...new Set(ids.filter((id): id is string => !!id))];
}
