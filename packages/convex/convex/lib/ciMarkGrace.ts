// A leaf with no imports, so what only writes a lease (lib/ciClosing.ts) does not load ciStatus.ts.
/** How long a lease's change may wait for GitHub to take its status before the check posts it again. */
export const MARK_GRACE_MS = 2 * 60_000;
