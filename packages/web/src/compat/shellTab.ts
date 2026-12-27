import { useInboxStore } from "../../store/inboxStore";
import { borrowsTabShell } from "../../lib/desktop";

/**
 * What `pick` reads from the active tab's address (query included), for code
 * drawn outside every pane, like the sidebar: a move inside a tab changes the
 * tab and the browser's address, never React Router's own. Null when this
 * document shows no tab of its own: a detached tab window or a browser pane's
 * page hydrates the SHARED tabs, and the active one there belongs to another
 * window. `pick` narrows what the caller re-renders for.
 */
export function useActiveTabAddress(pick: (address: string) => string): string | null {
  const picked = useInboxStore((s) => {
    const path = s.activeTabId ? s.tabs.find((t) => t.id === s.activeTabId)?.path : null;
    return path ? pick(path) : null;
  });
  return borrowsTabShell() ? null : picked;
}
