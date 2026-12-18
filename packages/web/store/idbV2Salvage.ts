// The one-time salvage of the retired local-first v2 databases, behind
// salvageLocalFirstV2Data (idbCache.ts).

export function readV2LegacyOutbox(name: string): Promise<unknown[]> {
  return new Promise((resolve) => {
    const req = indexedDB.open(name);
    // A database wedged by the very failure mode that retired v2 must not
    // wedge boot: give up quietly and let deletion (or the next boot) win.
    const timer = setTimeout(() => resolve([]), 10_000);
    req.onerror = () => { clearTimeout(timer); resolve([]); };
    req.onsuccess = () => {
      const vdb = req.result;
      try {
        if (!vdb.objectStoreNames.contains("legacyOutbox")) {
          clearTimeout(timer); vdb.close(); resolve([]); return;
        }
        const get = vdb.transaction("legacyOutbox", "readonly").objectStore("legacyOutbox").getAll();
        get.onsuccess = () => { clearTimeout(timer); vdb.close(); resolve(get.result ?? []); };
        get.onerror = () => { clearTimeout(timer); vdb.close(); resolve([]); };
      } catch {
        clearTimeout(timer); vdb.close(); resolve([]);
      }
    };
  });
}

export function deleteDatabaseWithTimeout(name: string): Promise<void> {
  return new Promise((resolve) => {
    const req = indexedDB.deleteDatabase(name);
    // deleteDatabase blocks while another tab holds a connection; don't let
    // that stall boot — the next boot retries.
    const timer = setTimeout(() => resolve(), 10_000);
    const done = () => { clearTimeout(timer); resolve(); };
    req.onsuccess = done;
    req.onerror = done;
    req.onblocked = () => { /* keep waiting until timeout */ };
  });
}

// Earlier builds parked durable writes in per-principal databases
// ("codecast-store-v2:<origin>:<principal>", legacyOutbox store). Move any
// parked rows into the dispatch outbox so nothing a user typed is lost, then
// delete those databases (and the "codecast-launcher-v2:*" launcher metadata).
// Row shape is compatible: both sides persisted the middleware's OutboxEntry.
export async function salvageV2Outboxes(put: (row: unknown) => Promise<unknown>): Promise<number> {
  if (typeof indexedDB === "undefined" || typeof indexedDB.databases !== "function") return 0;
  let salvaged = 0;
  let names: string[] = [];
  try {
    names = (await indexedDB.databases())
      .map((d) => d.name)
      .filter((n): n is string =>
        !!n && (n.startsWith("codecast-store-v2:") || n.startsWith("codecast-launcher-v2:")));
  } catch {
    return 0;
  }
  for (const name of names) {
    try {
      if (name.startsWith("codecast-store-v2:")) {
        const rows = await readV2LegacyOutbox(name);
        for (const row of rows) {
          if (!row || typeof row !== "object" || typeof (row as any).id !== "string") continue;
          await put(row);
          salvaged++;
        }
      }
      await deleteDatabaseWithTimeout(name);
    } catch (error) {
      console.error(`[idbCache] v2 salvage failed for ${name}`, error);
    }
  }
  if (salvaged > 0) console.warn(`[idbCache] salvaged ${salvaged} parked writes from retired v2 storage`);
  return salvaged;
}
