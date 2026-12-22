// Whether a fork through the serve sidecar can keep what the conversation shows, and where it must cut. Asked of the
// OpenCode store (read only) before the fork route is called, because the server's own answer cannot be trusted to say:
//   - 2.x knows some ids under another name (a compaction summary, a failed message's banner), and 404s on the held id.
//   - 2.x forks leave out turns the person typed in 1.x after an upgrade, and still answer 200.
//   - 1.x answers 200 and copies the WHOLE history when asked to fork before a message only 2.x has.
// A fork that cannot keep it is not made: the caller rebuilds the session from the conversation instead (the daemon's
// own fallback for a fork that throws). Loaded by dynamic import from opencodeServer.ts, so it stays off the boot graph.

import { hasV1, hasV2, opencodeStoreKind, opencodeV2MessageId } from "./opencodeStorageQuery.js";
import type { OpencodeSql } from "./opencodeStorageQuery.js";

/** A fork that was not made because it would not have kept the conversation. The message names the OpenCode version. */
export class OpencodeForkRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpencodeForkRefusedError";
  }
}

export type OpencodeForkPlan = { kind: "fork"; messageID?: string } | { kind: "rebuild"; why: string };

/** The newest message both copies hold, the way the reader finds the cut (opencodeStorageQuery.ts, SHARED_CUT_SQL). */
const SHARED_CUT_SQL = "SELECT m.id, m.time_created FROM message m WHERE m.session_id = ? AND EXISTS (SELECT 1 FROM session_message s WHERE s.id = m.id) ORDER BY m.time_created DESC, m.id DESC LIMIT 1";
const ONE_X_AFTER_SQL = "SELECT id, time_created, data FROM message WHERE session_id = ? AND (time_created, id) > (?, ?) ORDER BY time_created, id";
const ONE_X_ALL_SQL = "SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id";

function json(data: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(data);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** When the oldest turn only 1.x holds was made, or null when 2.x holds everything the conversation shows. These are
 *  the 1.x messages after the newest one both copies hold, minus the summaries 2.x folded into a compaction message
 *  (the same set the reader adds to the 2.x list). */
function oldestTurnOnly1x(db: OpencodeSql, sessionId: string): { at: number; count: number } | null {
  const cut = db.query(SHARED_CUT_SQL).get(sessionId);
  const rows: { id: string; time_created: number; data: string }[] = cut ? db.query(ONE_X_AFTER_SQL).all(sessionId, cut.time_created, cut.id) : db.query(ONE_X_ALL_SQL).all(sessionId);
  const compaction = db.query("SELECT 1 FROM session_message WHERE id = ? AND session_id = ? AND type = 'compaction'");
  const mine = rows.filter((row) => {
    const info = json(row.data);
    return !(info?.summary === true && typeof info.parentID === "string" && compaction.get(info.parentID, sessionId) != null);
  });
  return mine.length ? { at: mine[0].time_created, count: mine.length } : null;
}

/**
 * `heldId` is the message id the conversation holds for the cut: the fork keeps everything strictly before it, and
 * none means a fork of the whole session. `api` is the dialect of the running server, asked of the server.
 */
export function planOpencodeFork(db: OpencodeSql | null, api: "v1" | "v2", sessionId: string, heldId?: string): OpencodeForkPlan {
  const name = api === "v2" ? "OpenCode 2.x" : "OpenCode 1.x";
  if (!db) return { kind: "rebuild", why: `${name} could not be checked against its store (the file is missing or unreadable), so the fork was not made` };
  const kind = opencodeStoreKind(db);

  if (api === "v1") {
    if (!heldId) return { kind: "fork" };
    // A 1.x server asked to fork before a message it does not hold answers 200 and copies the whole history.
    if (!hasV1(kind) || db.query("SELECT 1 FROM message WHERE id = ? AND session_id = ?").get(heldId, sessionId) == null) {
      return { kind: "rebuild", why: `OpenCode 1.x does not hold message ${heldId}, and a 1.x server asked to fork before a message it does not hold copies the whole session, so the fork was not made` };
    }
    return { kind: "fork", messageID: heldId };
  }

  if (!hasV2(kind)) return { kind: "rebuild", why: "OpenCode 2.x has no store of its own sessions here, so the fork was not made" };
  let cutAt = Number.POSITIVE_INFINITY;
  let messageID: string | undefined;
  if (heldId) {
    const ref = opencodeV2MessageId(db, sessionId, heldId);
    if (ref.kind === "v1-only" || ref.kind === "unknown") {
      const why = ref.kind === "v1-only" ? "only OpenCode 1.x holds it" : "OpenCode does not hold it";
      return { kind: "rebuild", why: `OpenCode 2.x has no message ${heldId} (${why}), so the fork was not made` };
    }
    if (ref.kind !== "full") {
      messageID = ref.id;
      const row = db.query("SELECT time_created FROM session_message WHERE id = ? AND session_id = ?").get(ref.id, sessionId);
      if (!row) return { kind: "rebuild", why: `OpenCode 2.x has no message ${ref.id}, so the fork was not made` };
      cutAt = row.time_created;
    }
  }
  // A 2.x fork keeps only what 2.x holds. A turn typed in 1.x before the cut would be left out, and the server says nothing.
  const lost = hasV1(kind) ? oldestTurnOnly1x(db, sessionId) : null;
  if (lost && lost.at < cutAt) {
    return { kind: "rebuild", why: `${lost.count === 1 ? "A turn" : `${lost.count} turns`} typed in OpenCode 1.x ${lost.count === 1 ? "is" : "are"} not in the 2.x session, so a 2.x fork would leave ${lost.count === 1 ? "it" : "them"} out and the fork was not made` };
  }
  return { kind: "fork", ...(messageID ? { messageID } : {}) };
}
