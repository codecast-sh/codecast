// How much a pull request in each shepherd state needs somebody, lower first. The one home of the order: the server
// picks the card's primary by it (convex lib/prCardStatus) and the web's card picks the chip it draws by it
// (web lib/prCardChoice), so a reader that draws only the primary shows the same one. What the author must fix
// (red checks, changes requested, a conflict), then what waits on somebody, then open with nothing left to do, then
// a draft, then what is over. A word nobody knows is plain open.
const SHEPHERD_NEED: Record<string, number> = {
  ci_red: 0, changes_requested: 0, conflicts: 0,
  behind: 1, review_pending: 1, ci_pending: 1,
  draft: 3,
  merged: 4, closed: 4,
};

/** 0 (breaks) to 4 (over): how much a pull request in this shepherd state needs somebody. */
export const shepherdNeed = (state: string | null | undefined): number => SHEPHERD_NEED[state ?? ""] ?? 2;

/**
 * The same for a pull request the person's own machine watches: one whose machine cannot read it until the person signs
 * gh in (`stopped`, contracts watchedPr watchNeedsPerson) needs them before anything else, -1.
 */
export const watchedNeed = (state: string | null | undefined, stopped: boolean): number => stopped ? -1 : shepherdNeed(state);
