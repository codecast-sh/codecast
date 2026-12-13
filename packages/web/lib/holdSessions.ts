// Before a priority's line closes, stashes or snoozes a session, the store
// must hold that session's row: the inbox's actions write by patching it
// (hideSessionInDraft, setSessionSnoozeInDraft), and an absent row patches
// nothing, so the press would do nothing anywhere. A priority lists the
// viewer's old sessions the inbox window no longer holds, so each one missing
// is fetched as a real inbox row (api.conversations.getConversation, the deep
// link's path) and seeded without moving the view; a bare stub would lack the
// facts Close reads to tell a set-aside from a kill (a pending wake). Both
// apps call it, so it imports by relative path only.
import { api } from "@codecast/convex/convex/_generated/api";
import { sessionRowFromConversation, useInboxStore } from "../store/inboxStore";

/** What it needs of a Convex client: one query. */
export type QueryClient = { query: (fn: any, args: any) => Promise<any> };

const held = (id: string) => {
  const st = useInboxStore.getState() as { sessions: Record<string, unknown>; conversations: Record<string, unknown> };
  return !!(st.sessions[id] ?? st.conversations[id]);
};

/** The ids the store holds once every missing one has been fetched and seeded; one the server will not hand over is left out. */
export async function holdSessions(convex: QueryClient, ids: readonly string[]): Promise<string[]> {
  await Promise.all(ids.filter((id) => !held(id)).map(async (id) => {
    try {
      const data = await convex.query(api.conversations.getConversation, { conversation_id: id, limit: 1 });
      if (data) useInboxStore.getState().seedSession(sessionRowFromConversation(id, data));
    } catch (err) {
      console.warn("[holdSessions] fetch failed", { id, err });
    }
  }));
  return ids.filter(held);
}
