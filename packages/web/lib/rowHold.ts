// Holding a sidebar row in place while the pointer is over the list (ct-104467).
//
// A hover action that moves a card to another section (Pin, Unpin, Restore)
// writes the store at once, and the card used to jump at once too, so the next
// press at the same spot landed on whichever card slid under the pointer. A
// hold records the fields a press changed, at their values from before the
// press. The list places its rows over those held values, so every row keeps
// its slot, and draws each card from its live row, so the pressed card shows
// what the press did (its Pin button reads Unpin). Dropping the holds, when the
// pointer leaves the list, lets the rows settle where the store puts them.

/** Session id → the fields its presses changed, at their pre-press values. */
export type RowHolds = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

export const NO_ROW_HOLDS: RowHolds = Object.freeze({});

/**
 * Adds to `holds` every field that differs between a row before and after a
 * press. A field already held keeps its first value, so a run of presses on
 * one card (Pin, Unpin, Pin) holds the card where it stood before the first.
 */
export function holdChangedFields<T extends object>(holds: RowHolds, id: string, before: T | undefined, after: T | undefined): RowHolds {
  if (!before || !after || before === after) return holds;
  const prior = holds[id] ?? {};
  let next: Record<string, unknown> | null = null;
  const b = before as Record<string, unknown>;
  const a = after as Record<string, unknown>;
  for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (Object.is(b[key], a[key]) || key in prior) continue;
    next ??= { ...prior };
    next[key] = b[key];
  }
  return next ? { ...holds, [id]: next } : holds;
}

/** The sessions map with each held row's held fields laid over its live row. */
export function withHeldFields<T extends object>(sessions: Record<string, T>, holds: RowHolds): Record<string, T> {
  let out: Record<string, T> | null = null;
  for (const id in holds) {
    const live = sessions[id];
    if (!live) continue;
    out ??= { ...sessions };
    out[id] = { ...live, ...holds[id] } as T;
  }
  return out ?? sessions;
}

/**
 * Swaps each held row in a placement's row lists back to its live row, so the
 * slot is the held one and the card drawn in it is current.
 */
export function withLiveRows<P extends object>(placed: P, sessions: Record<string, { _id: string }>, holds: RowHolds): P {
  const live = (row: unknown) => {
    const id = (row as { _id?: string } | null)?._id;
    return id && id in holds && sessions[id] ? sessions[id] : row;
  };
  const out = { ...placed } as Record<string, unknown>;
  for (const key in out) {
    const value = out[key];
    if (Array.isArray(value)) out[key] = value.map(live);
  }
  return out as P;
}
