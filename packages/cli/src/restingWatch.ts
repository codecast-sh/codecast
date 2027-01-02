// A live query for a watch that only needs to know soon, not at once. The server re-runs a live query on every write to
// anything it read, and `cast sessions -w` reads the whole inbox: about 1.7 s a run, one right after the other all day
// on a busy account (2,400 s of database time an hour, 2027-01-02). So after each answer the subscription goes, and is
// asked again after a rest. What changed meanwhile comes with that next answer.

/** The one method used of a ConvexClient. */
type LiveClient = { onUpdate(query: any, args: any, callback: (value: any) => void): () => void };

export const WATCH_REST_MS = 10_000;

/** Calls `onAnswer` with each answer of `query`, at most one per `rest`. Returns what stops it. */
export function restingWatch(client: LiveClient, query: string, args: Record<string, unknown>, onAnswer: (value: any) => void, rest = WATCH_REST_MS): () => void {
  let stopped = false;
  let off: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ask = () => {
    let answered = false;
    const leave = client.onUpdate(query, args, (value) => {
      if (stopped || answered) return;
      answered = true;
      // An answer already in hand can arrive before onUpdate has returned what ends it.
      off?.();
      off = null;
      timer = setTimeout(ask, rest);
      onAnswer(value);
    });
    if (answered) leave();
    else off = leave;
  };
  ask();
  return () => {
    stopped = true;
    clearTimeout(timer);
    off?.();
  };
}
