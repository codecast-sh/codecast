// Which changes this window holds a live `codeChanges.get` answer of (hooks/useCodeChanges useSyncCodeChange). The
// `codeChangeDetails` row outlives its reader, on disk too, and nothing refreshes it then: what moves by itself in it (a
// run, a card, how far a deploy got) is current only while some reader keeps the answer live. Window state, never stored.
// Relative imports only: the phone reads it too.
const live = new Map<string, number>();
const listeners = new Set<() => void>();
const moved = () => { for (const told of [...listeners]) told(); };

/** Hold a change's answer as live while a reader keeps it subscribed. Returns the release. */
export function holdLiveCodeChange(id: string): () => void {
  live.set(id, (live.get(id) ?? 0) + 1);
  if (live.get(id) === 1) moved();
  return () => {
    const left = (live.get(id) ?? 1) - 1;
    if (left > 0) return void live.set(id, left);
    live.delete(id);
    moved();
  };
}

export const codeChangeReadLive = (id: string): boolean => live.has(id);

export function onLiveCodeChanges(told: () => void): () => void {
  listeners.add(told);
  return () => void listeners.delete(told);
}
