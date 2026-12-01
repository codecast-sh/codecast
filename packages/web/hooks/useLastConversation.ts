import { useState } from "react";
import { useInboxStore } from "../store/inboxStore";
import { conversationIdFromPath } from "../lib/desktopHandoff";
import { isInboxRoute } from "../lib/inboxRouting";

// The conversation this tab showed last, so a level that replaces the session
// list (the rail's Chat level, components/sidebar/ModernSidebar) can lead
// straight back to it (ct-104050). A conversation page names it in its path;
// the inbox names it as the session it has open. Pages that show no
// conversation (a chat room, a task) leave it as it was, so a second room
// still leads back to the conversation, not to the room before. Null until
// the tab has shown one; `current` while the page still shows it.
export function useLastConversation(pathname: string | null | undefined): { id: string | null; current: boolean } {
  const inbox = isInboxRoute(pathname);
  const inboxOpen = useInboxStore((s) => (inbox ? s.currentSessionId : null));
  const shown = (pathname ? conversationIdFromPath(pathname) : null) ?? inboxOpen;
  const [last, setLast] = useState<string | null>(shown);
  // Render-phase, so the first paint of the next page already knows it.
  if (shown && shown !== last) setLast(shown);
  return { id: shown ?? last, current: !!shown };
}
