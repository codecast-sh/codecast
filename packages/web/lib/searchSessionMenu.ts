// What a right-click on a search result opens its menu with. A result is often
// a session this app never held, and the menu's verbs read the store: who may
// name it (sessionVerbAccess), and the copy Rename and Pin write. So the
// result's own facts are stored first.
//
// They go to the conversations cache, never the inbox's sessions: a list row
// with no triage stamps would show an old or stashed session as a live card.
import { useInboxStore, type InboxSession } from "../store/inboxStore";
import type { SessionSearchRow } from "./instantSessionSearch";

type SearchResult = Pick<SessionSearchRow, "conversationId" | "title" | "isOwn">;

export function searchSessionMenu(row: SearchResult): { session: InboxSession; isForeign: boolean } {
  const id = row.conversationId;
  const store = useInboxStore.getState();
  const listed = store.sessions[id];
  // The full menu moves the inbox card, so it needs both: the person's own session, and its card.
  if (listed) return { session: listed, isForeign: row.isOwn !== true };
  const known: any = store.conversations[id];
  if (known?.is_own === undefined || !known.title) {
    store.syncRecord("conversations", id, { ...known, _id: id, title: known?.title || row.title, is_own: known?.is_own ?? row.isOwn === true });
  }
  // A session removed here a moment ago takes no copy back, so its menu keeps to opening and links.
  const held: any = useInboxStore.getState().conversations[id];
  return { session: (held ?? { _id: id, title: row.title }) as InboxSession, isForeign: true };
}
