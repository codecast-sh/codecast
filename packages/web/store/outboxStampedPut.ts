// The dispatch outbox's stamped put and in-place rewrite, over idbCache's
// database. idbCache keeps the account and docs-shots checks; these run the
// IndexedDB transactions.
import type Dexie from "dexie";
import { OUTBOX_STAMP_KEY, OUTBOX_STAMP_STORE, stampOutboxRow } from "@platform/engine";
import { storableActionArgs } from "../lib/tabSafePath";
import { retryOutboxPut } from "./outboxPutRetry";
import type { OutboxEntry } from "./idbCache";

export type OutboxDb = Dexie & {
  dispatchOutbox: Dexie.Table<OutboxEntry, string>;
  dispatchOutboxStamp: Dexie.Table<{ key: string; ts: number }, string>;
};

// A row new to the outbox is stamped inside this transaction, past every row
// already there, so two windows' writes never share a stamp (engine F39),
// from the stamp row beside the outbox rather than a read of every row; a
// row put again keeps its stamp, on disk or, after a failed put, off it
// (keptOutboxStamp, engine soak 138). The engine adopts the stamp returned.
// The whole transaction retries past a transient IndexedDB TimeoutError
// (ct-75824), and the retry is a put again too.
export function putStampedOutboxRow(db: OutboxDb, entry: OutboxEntry, keepStamp: boolean): Promise<number> {
  // The engine hands over the args as the caller passed them; a tab address in them is stored in its safe form (lib/tabSafePath).
  const stored = { ...entry, args: storableActionArgs(entry.action, entry.args) };
  // A database opened without the stamp store (a schema number that already
  // meant another schema on this origin) keeps the scan: a transaction naming
  // a store the database lacks fails.
  const stampTable = hasStampStore(db) ? db.dispatchOutboxStamp : null;
  return retryOutboxPut((attempt) => db.transaction("rw", stampTable ? [db.dispatchOutbox, stampTable] : [db.dispatchOutbox], async () => {
    if (await db.dispatchOutbox.get(stored.id)) {
      await db.dispatchOutbox.put(stored);
      return stored.ts;
    }
    const ts = await stampOutboxRow({
      stamps: async () => { const stamps: number[] = []; await db.dispatchOutbox.each((row: OutboxEntry) => { stamps.push(row.ts); }); return stamps; },
      high: stampTable ? {
        read: async () => (await stampTable.get(OUTBOX_STAMP_KEY))?.ts,
        write: async (high) => { await stampTable.put({ key: OUTBOX_STAMP_KEY, ts: high }); },
      } : null,
    }, stored.ts, keepStamp || attempt > 0);
    await db.dispatchOutbox.put(ts === stored.ts ? stored : { ...stored, ts });
    return ts;
  }));
}

function hasStampStore(db: OutboxDb): boolean {
  try {
    return db.isOpen() && db.backendDB().objectStoreNames.contains(OUTBOX_STAMP_STORE);
  } catch {
    return false;
  }
}

// Rewrites a parked row only while it is still on disk, in one transaction:
// another window may deliver and remove the row between the engine's read and
// its write, and a put would bring the delivered write back to be sent again.
export function rewriteOutboxRow(db: OutboxDb, id: string, edit: (entry: OutboxEntry) => OutboxEntry | undefined): Promise<void> {
  return db.transaction("rw", db.dispatchOutbox, async () => {
    const current = await db.dispatchOutbox.get(id);
    if (!current) return;
    const next = edit(current);
    if (next) await db.dispatchOutbox.put({ ...next, args: storableActionArgs(next.action, next.args) });
  });
}
