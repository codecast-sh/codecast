// The outbox's stamped put, batched: rows a page enqueues in one tick go to
// disk in one readwrite transaction over the outbox and its stamp store, with
// the stamp row read and written once for the lot (stampOutboxRows, F39). For
// any Dexie cache holding the outbox and the stamp store: the engine's
// createIdbCache and codecast's own cache.
import type Dexie from "dexie";
import { OUTBOX_STAMP_KEY, stampOutboxRows, type OutboxStampItem } from "./stampClock";
import type { OutboxEntry } from "./types";

export type OutboxPut = {
  /** The row as it is stored. */
  row: OutboxEntry;
  /** Put before (that put failed): keeps its stamp (keptOutboxStamp). */
  keep?: boolean;
  /** Its first put under an id this page minted: no row with its id can be on disk, so it is not looked up. */
  fresh?: boolean;
};

/**
 * Puts rows in the outbox in one transaction, resolving to the stamp each is
 * stored under. A row already on disk under its id, or earlier in the batch,
 * keeps its own stamp; a new one is minted past every row on disk and every
 * row before it. `stampTable` is null where the database lacks the stamp
 * store (not yet upgraded): every batch then scans. `retried`: the batch's
 * earlier transaction failed, so each row is a put again.
 */
export function putStampedOutboxRows(
  db: Dexie,
  outbox: Dexie.Table<OutboxEntry, string>,
  stampTable: Dexie.Table<{ key: string; ts: number }, string> | null,
  puts: readonly OutboxPut[],
  retried = false,
): Promise<number[]> {
  return db.transaction("rw", stampTable ? [outbox, stampTable] : [outbox], async () => {
    const lookups = puts.filter((p) => !p.fresh).map((p) => p.row.id);
    const onDisk = new Set(lookups.length ? (await outbox.bulkGet(lookups)).flatMap((r) => (r ? [r.id] : [])) : []);
    const seen = new Set<string>();
    const items: OutboxStampItem[] = puts.map((p) => {
      const existing = seen.has(p.row.id) || onDisk.has(p.row.id);
      seen.add(p.row.id);
      return { own: p.row.ts, keep: !!p.keep || retried, existing };
    });
    const stamps = await stampOutboxRows({
      stamps: async () => { const out: number[] = []; await outbox.each((row) => { out.push(row.ts); }); return out; },
      high: stampTable ? {
        read: async () => (await stampTable.get(OUTBOX_STAMP_KEY))?.ts,
        write: async (high) => { await stampTable.put({ key: OUTBOX_STAMP_KEY, ts: high }); },
      } : null,
    }, items);
    await outbox.bulkPut(puts.map((p, i) => (stamps[i] === p.row.ts ? p.row : { ...p.row, ts: stamps[i] })));
    return stamps;
  });
}

/**
 * Gathers the calls made in one tick and hands them to `run` together, each
 * call resolving to its own result. A failed run rejects every call in it.
 */
export function tickBatched<I, R>(run: (items: I[]) => Promise<R[]>): (item: I) => Promise<R> {
  let queue: Array<{ item: I; resolve: (r: R) => void; reject: (e: unknown) => void }> = [];
  const flush = () => {
    const batch = queue;
    queue = [];
    let done: Promise<R[]>;
    try { done = run(batch.map((q) => q.item)); } catch (error) { done = Promise.reject(error); }
    done.then(
      (results) => batch.forEach((q, i) => q.resolve(results[i])),
      (error) => batch.forEach((q) => q.reject(error)),
    );
  };
  return (item) => new Promise<R>((resolve, reject) => {
    queue.push({ item, resolve, reject });
    if (queue.length === 1) queueMicrotask(flush);
  });
}
