// conversations.pending_since and person_waiting_since: when the oldest message
// still undelivered to a session was queued, and the oldest one a person wrote.
// The inbox reads both off the row (shared contracts/machineWait.ts): a session
// only machines wait on keeps what it declared while its machine does not serve
// it, one a person waits on is theirs to see, and the line for a machine says
// how long the longest wait is.
//
// Kept true by makeQueueWaitDb, which every wrapped mutation's db passes
// through (functions.ts), because has_pending_messages is written in ten places:
//   - the flag going up stamps pending_since from the queue, once;
//   - the flag coming down clears both;
//   - a person's message joining the queue stamps person_waiting_since;
//   - a message leaving the queue while others wait moves both on, so a busy
//     queue that keeps draining never reads as one long wait.
import type { Id } from "../_generated/dataModel";

/** The statuses clearHasPendingIfQuiet counts as still in flight. */
const WAITING_STATUSES = ["pending", "injected"] as const;
/** Rows read per status to find the next person's message. One past it reads as none left. */
const PERSON_SCAN = 50;

const queueOf = (db: any, conversationId: Id<"conversations">, status: (typeof WAITING_STATUSES)[number]) =>
  db.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("status", status));

const oldest = (rows: any[]): number | undefined => (rows.length ? Math.min(...rows.map((r) => r.created_at)) : undefined);

async function oldestWaiting(db: any, conversationId: Id<"conversations">): Promise<number | undefined> {
  return oldest((await Promise.all(WAITING_STATUSES.map((s) => queueOf(db, conversationId, s).first()))).filter(Boolean));
}

async function oldestPersonWaiting(db: any, conversationId: Id<"conversations">): Promise<number | undefined> {
  const rows: any[][] = await Promise.all(WAITING_STATUSES.map((s) => queueOf(db, conversationId, s).take(PERSON_SCAN)));
  return oldest(rows.flat().filter((r) => r.human === true));
}

export function makeQueueWaitDb(db: any, rawDb: any): any {
  if (typeof rawDb?.normalizeId !== "function") return db;
  const is = (table: string, id: any) => !!rawDb.normalizeId(table, String(id));

  const personJoined = async (row: any) => {
    if (row?.human !== true) return;
    const conv = await rawDb.get(row.conversation_id);
    if (conv && conv.person_waiting_since === undefined) await db.patch(conv._id, { person_waiting_since: row.created_at });
  };

  const left = async (row: any) => {
    const conv = row && (await rawDb.get(row.conversation_id));
    if (!conv) return;
    const next: Record<string, number | undefined> = {};
    if (conv.pending_since !== undefined) {
      const since = await oldestWaiting(rawDb, conv._id);
      // An empty queue is the flag's to clear.
      if (since !== undefined && since !== conv.pending_since) next.pending_since = since;
    }
    if (row.human === true && conv.person_waiting_since !== undefined) {
      const since = await oldestPersonWaiting(rawDb, conv._id);
      if (since !== conv.person_waiting_since) next.person_waiting_since = since;
    }
    if (Object.keys(next).length) await db.patch(conv._id, next);
  };

  return {
    ...db,
    get: (...args: any[]) => db.get(...args),
    query: (...args: any[]) => db.query(...args),
    normalizeId: (...args: any[]) => db.normalizeId(...args),
    system: db.system,
    async insert(table: string, doc: any) {
      const id = await db.insert(table, doc);
      if (table === "pending_messages" && doc?.status === "pending") await personJoined(doc);
      return id;
    },
    async patch(id: any, fields: any) {
      if (typeof fields?.has_pending_messages === "boolean" && is("conversations", id)) {
        if (!fields.has_pending_messages) return db.patch(id, { ...fields, pending_since: undefined, person_waiting_since: undefined });
        const conv = await rawDb.get(id);
        if (conv && conv.pending_since === undefined) {
          const [pending_since, person_waiting_since] = await Promise.all([oldestWaiting(rawDb, id), oldestPersonWaiting(rawDb, id)]);
          return db.patch(id, { ...fields, pending_since, person_waiting_since });
        }
        return db.patch(id, fields);
      }
      const res = await db.patch(id, fields);
      const status = fields?.status;
      if ((status === "pending" || status === "delivered" || status === "cancelled") && is("pending_messages", id)) {
        const row = await rawDb.get(id);
        if (status === "pending") await personJoined(row);
        // A kill cancels a queue row by row and then clears the flag, so a
        // cancelled machine message moves nothing on its own.
        else if (status === "delivered" || row?.human === true) await left(row);
      }
      return res;
    },
    replace: (...args: any[]) => db.replace(...args),
    delete: (...args: any[]) => db.delete(...args),
  };
}
