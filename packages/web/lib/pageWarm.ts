type Gallery = { _id: string; pages: { slug: string; created_at: number }[] };

export function pageSessions(visits: readonly { kind: string; key: string }[], warm: ReadonlySet<string>) {
  return [...new Set([...visits.filter(v => v.kind === "session").map(v => v.key), ...warm])];
}

// The open gallery owns the live subscription. Ahead of a click, read each
// membership once per message count, bounded even on a cold inbox.
export function warmGalleries(read: (id: string) => Promise<Gallery>, apply: (row: Gallery) => void) {
  let wanted = new Map<string, number>();
  const asked = new Map<string, number>();
  let pending: string[] = [];
  let active = 0;
  function pump() {
    while (active < 2 && pending.length) {
      const id = pending.shift()!;
      const count = wanted.get(id)!;
      asked.set(id, count);
      active++;
      void read(id).then(row => {
        if (wanted.get(id) === count) apply(row);
      }).catch(() => {
        if (asked.get(id) === count) asked.delete(id);
      }).finally(() => { active--; pump(); });
    }
  }
  return {
    update(next: Map<string, number>) {
      wanted = next;
      for (const key of asked.keys()) if (!wanted.has(key)) asked.delete(key);
      pending = [...wanted.keys()].filter(id => asked.get(id) !== wanted.get(id));
      pump();
    },
    stop() { wanted = new Map(); pending = []; },
  };
}
