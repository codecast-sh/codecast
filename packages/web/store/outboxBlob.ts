// The phone's dispatch outbox (idbCache.native.ts): server-bound mutations kept
// until acknowledged, in one JSON array under one storage key. Every
// enqueue/update/remove is a read-modify-write of that array, so each chains
// onto one tail promise; two in-flight calls would otherwise read one stale
// array and the second clobber the first.
import type { OutboxEntry } from "./idbCache";

type BlobStorage = { getItem(key: string): Promise<string | null>; setItem(key: string, value: string): Promise<unknown> };

export function createBlobOutbox(storage: () => BlobStorage | null, key: string) {
  let queue: Promise<unknown> = Promise.resolve();

  async function read(): Promise<OutboxEntry[]> {
    const s = storage();
    if (!s) return [];
    const raw = await s.getItem(key);
    if (raw == null) return [];
    return JSON.parse(raw) as OutboxEntry[];
  }

  function mutate(transform: (entries: OutboxEntry[]) => OutboxEntry[]) {
    if (!storage()) return;
    queue = queue
      .then(() => read())
      .then((entries) => storage()!.setItem(key, JSON.stringify(transform(entries))))
      .catch(() => {});
  }

  return {
    enqueueDispatch(entry: OutboxEntry) {
      mutate((entries) => [...entries.filter((e) => e.id !== entry.id), entry]);
    },
    // One window on the phone's outbox, and a serialized queue: a removed row stays removed, as on web.
    async updateDispatch(id: string, edit: (entry: OutboxEntry) => OutboxEntry | undefined): Promise<void> {
      mutate((entries) => entries.map((e) => (e.id === id ? edit(e) ?? e : e)));
      await queue;
    },
    removeDispatch(id: string) {
      mutate((entries) => entries.filter((e) => e.id !== id));
    },
    async loadOutbox(): Promise<OutboxEntry[]> {
      try {
        // Drain queued writes first so the read reflects every prior enqueue/remove.
        await queue;
        return (await read()).sort((a, b) => a.ts - b.ts);
      } catch {
        return [];
      }
    },
    /** Resolves once every queued write has landed (or failed). */
    drain(): Promise<unknown> {
      return queue.catch(() => {});
    },
  };
}
