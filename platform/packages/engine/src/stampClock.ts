// The newest outbox stamp any window of this origin has minted. Writes made in
// two windows without seeing each other (offline, or a relay that never came)
// could share a stamp, and then no window could tell which is newer: the older
// could be sent last and win (F39). localStorage is shared by every window of
// an origin and read and written synchronously, so each new stamp is minted
// past every stamp minted before it, in the order the writes actually ran.
// (The read and the write are not one step across processes, so two windows
// can still mint one stamp; every window breaks that tie the same way.)

export type StampClock = { read: () => number; write: (ts: number) => void };

// A stored stamp this far past the wall clock is not trusted (a skewed clock,
// a value from another build): stamps stay within it of the wall clock, so a
// window on an older build, which orders rows by wall-clock stamps, is never
// passed by more than the writes the origin made inside one moment.
export const STAMP_CLOCK_MAX_LEAD_MS = 1000;

/**
 * localStorage as the origin's stamp clock, or null where there is none. A
 * storage that throws (blocked, full, some private modes) leaves the window
 * on its own clock; `onError` hears of it once per page.
 */
export function defaultStampClock(name: string, onError?: (error: unknown) => void): StampClock | null {
  let ls: Storage | undefined;
  try {
    ls = (globalThis as { localStorage?: Storage }).localStorage;
  } catch (error) {
    onError?.(error);
    return null;
  }
  if (!ls || typeof ls.getItem !== "function") return null;
  const key = `local-first:stamp:${name}`;
  let reported = false;
  const fail = (error: unknown) => {
    if (reported) return;
    reported = true;
    onError?.(error);
  };
  return {
    read: () => {
      try {
        const v = Number(ls!.getItem(key));
        if (!Number.isFinite(v)) return 0;
        return v > Date.now() + STAMP_CLOCK_MAX_LEAD_MS ? 0 : v;
      } catch (error) {
        fail(error);
        return 0;
      }
    },
    write: (ts: number) => {
      try {
        ls!.setItem(key, String(ts));
      } catch (error) {
        fail(error);
      }
    },
  };
}

/**
 * The stamp a new outbox row is stored under, chosen inside the cache's write
 * transaction: one past the highest stamp in the outbox when that is later
 * than the row's own, never more than STAMP_CLOCK_MAX_LEAD_MS past the wall
 * clock. IndexedDB runs readwrite transactions on one store one at a time
 * across every window of the origin, so two windows' rows can never share a
 * stamp there, with or without localStorage (F39).
 */
export function mintOutboxStamp(own: number, highestOnDisk: number): number {
  const next = highestOnDisk + 1;
  if (!(next > own)) return own;
  return next > Date.now() + STAMP_CLOCK_MAX_LEAD_MS ? own : next;
}

/**
 * The stamp a row put again is stored under when it is new to disk (its first
 * put failed): its own. It was stamped when it was written, and this page's
 * later writes were stamped after it, so minting it past the rows on disk
 * would put it after writes made later (soak 138). Only a row on disk with
 * exactly that stamp moves it, to just above it and below the next stamp
 * there, so no two rows share a stamp (F39) and it passes no row.
 */
export function keptOutboxStamp(own: number, onDisk: Iterable<number>): number {
  let taken = false;
  let next = Infinity;
  for (const ts of onDisk) {
    if (ts === own) taken = true;
    else if (ts > own && ts < next) next = ts;
  }
  if (!taken) return own;
  return own + Math.min(0.5, (next - own) / 2);
}
