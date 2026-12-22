// The answers and stored values that still give a hidden address to someone else, found by
// hideEmail.sweep.test.ts. Nothing is left: the label code moved onto the helper. An entry that is added again
// fails the sweep's own test below it. A testkit (two dots), so the Convex bundler does not deploy it.
export const KNOWN_LEAKS: string[] = [];

/** The stored values that still hold it, by table and path (`*` for a position in a list). */
export const KNOWN_STORED: string[] = [];

/** The queries that return a person's raw display name, which sign-in fills with the address for some accounts. Every
 *  one now projects the column through `nameColumn`, so none is left. Found by running the sweep with the hider's name
 *  set to her address, and a test fails when one is added. */
export const KNOWN_NAME_LEAKS: string[] = [];
