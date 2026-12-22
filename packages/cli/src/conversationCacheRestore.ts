// conversations.json is the daemon's only local record of which conversation a
// session belongs to. A session missing from it gets no status reconcile and is
// "conversation-unknown" to hibernation, and an idle one never writes a line
// that would add it back. On 2026-12-16 a test that saved its two-entry fixture
// map over the real file left 200 live sessions on one Mac in that state.
//
// The server's managed_sessions rows carry the conversation for every session
// this daemon runs, so a live session the file lacks takes its entry from there.
// An entry the file already holds is never replaced: the file stays the record,
// and the server only fills gaps in it.
//
// A restored entry is a link this machine never saw made (the server's row may itself have come from a guess), so it is recorded as a guess
// before it is written (guessed-links.json, localConversationMap.ts), and the cleanup of a deleted temporary session leaves the files of such
// an id. A row whose mark cannot be written is not restored.

import { markGuessedLink } from "./localConversationMap.js";

/** Fills `cache` (and `mirror`, the daemon's live copy) from `rows`; returns how many it added. */
export function restoreMissingConversations(
  rows: ReadonlyArray<{ session_id: string; conversation_id?: string }>,
  cache: Record<string, string>,
  isLive: (sessionId: string) => boolean,
  mirror?: Record<string, string> | null,
): number {
  let added = 0;
  for (const row of rows) {
    if (!row.conversation_id || cache[row.session_id] || !isLive(row.session_id)) continue;
    try { markGuessedLink(row.session_id, row.conversation_id); } catch { continue; }
    cache[row.session_id] = row.conversation_id;
    if (mirror) mirror[row.session_id] = row.conversation_id;
    added++;
  }
  return added;
}
