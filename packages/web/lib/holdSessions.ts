// Before a priority's line finishes or snoozes a session, the store must hold
// that session's inbox row (`sessions`): the inbox's actions write by patching
// it (hideSessionInDraft, setSessionSnoozeInDraft), and the inbox and the
// line's mark read nothing else. A `conversations` meta row is not one: it can
// be a bare placeholder, and no inbox draws it, so a Done patched there alone
// left the line open. A priority lists the viewer's old sessions the inbox
// window no longer holds, so each one missing is fetched as the inbox's own row
// (getInboxSessionsByIds, the heal's read), which carries what Done reads (a
// pending wake, whose session it is) and the viewer's own triage, and seeded
// without moving the view. Both apps call it, so it imports by relative path only.
import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";

/** What it needs of a Convex client: one query. */
export type QueryClient = { query: (fn: any, args: any) => Promise<any> };

const held = (id: string) => !!useInboxStore.getState().sessions[id];

/** The ids the store holds once every missing one has been fetched and seeded; one the server will not hand over is left out. */
export async function holdSessions(convex: QueryClient, ids: readonly string[]): Promise<string[]> {
  const missing = ids.filter((id) => !held(id));
  if (missing.length) {
    try {
      const { sessions } = await convex.query(api.conversations.getInboxSessionsByIds, { ids: missing });
      for (const row of sessions) useInboxStore.getState().seedSession(row);
    } catch (err) {
      console.warn("[holdSessions] fetch failed", { ids: missing, err });
    }
  }
  return ids.filter(held);
}
