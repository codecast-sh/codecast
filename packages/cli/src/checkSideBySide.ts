/**
 * The order one `cast check` runs its programs in: the first takes a place in
 * the machine's queue as any ask does, and while it runs the others start
 * beside it, each only when the machine has a slot and the memory to spare and
 * nobody else is waiting (startIfSpare, checkCapacity.ts). They ran one after
 * another before, whatever room there was: rounds that started two or more
 * programs from scratch held Ship runs 1,007 of the 1,227 minutes they spent on
 * typecheck alone (ct-117735).
 */

/** How often the programs still to run are offered a spare slot. */
const SPARE_EVERY_MS = 5_000;

export interface SideBySide<T> {
  /** One program's whole ask. It calls `up` once its watcher runs, so it waits in the queue no longer. It never rejects. */
  run: (target: T, up: () => void) => Promise<void>;
  /** Whether this one may run now beside those in flight. */
  spare: (target: T) => Promise<boolean>;
  everyMs?: number;
}

/**
 * Run every target. With none in flight the next one runs whatever the
 * machine's state, which is its turn in the queue. Beside one in flight
 * another runs only when `spare` says so, and none is offered while one of
 * these still queues: one check waits in one place at a time.
 */
export async function sideBySide<T>(targets: T[], o: SideBySide<T>): Promise<void> {
  const waiting = [...targets];
  const flying = new Set<Promise<void>>();
  let queued = 0;
  // The next offer comes when a program is up or done, else after everyMs.
  let wake = () => {};
  const fly = (target: T) => {
    waiting.splice(waiting.indexOf(target), 1);
    queued++;
    let isUp = false;
    const up = () => { if (!isUp) { isUp = true; queued--; wake(); } };
    const flight: Promise<void> = o.run(target, up).finally(() => { up(); flying.delete(flight); });
    flying.add(flight);
  };
  while (waiting.length || flying.size) {
    if (!flying.size) fly(waiting[0]!);
    else if (!queued) for (const target of [...waiting]) if (!queued && flying.size && await o.spare(target)) fly(target);
    if (!flying.size) continue;
    const woken = new Promise<void>((resolve) => { wake = resolve; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = waiting.length ? [new Promise<void>((resolve) => { timer = setTimeout(resolve, o.everyMs ?? SPARE_EVERY_MS); })] : [];
    await Promise.race([...flying, woken, ...tick]);
    clearTimeout(timer);
  }
}

/** Where one program's time went, in ms: behind this ask's own programs, in the machine's queue, and on its pass. */
export interface ProgramTime { own: number; queued: number; pass: number }

/** A time as the result line and the event log carry it, short enough that eight programs fit a run's record (RESULT_PREVIEW_CHARS). */
export const timeWords = (t: ProgramTime): string => {
  const s = (ms: number) => `${Math.round(ms / 1000)}s`;
  return `own ${s(t.own)}, queued ${s(t.queued)}, pass ${s(t.pass)}`;
};
