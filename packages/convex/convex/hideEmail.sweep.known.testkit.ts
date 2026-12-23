// The answers and stored values that still give a hidden address to someone else, found by
// hideEmail.sweep.test.ts. Nothing is left: the label code moved onto the helper. An entry that is added again
// fails the sweep's own test below it. A testkit (two dots), so the Convex bundler does not deploy it.
export const KNOWN_LEAKS: string[] = [];

/** Public queries that leak the same way and that the sweep's generic fill cannot reach (they need a server's name, and an
 *  admin who reads its log). hideEmail.sweep.test.ts reads each one by hand and checks it leaks exactly while listed. */
export const KNOWN_LEAKS_BY_HAND: string[] = [];

/** The stored values that still hold it, by table and path (`*` for a position in a list). */
export const KNOWN_STORED: string[] = [];
