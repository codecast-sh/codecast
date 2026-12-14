// A decision card posted with a page waits in `checking` while two independent
// readers read it (convex lib/cardReaders.ts). Nobody is told of it yet, but the
// people it asks can find it and answer it (convex openToAnswer), so a surface
// shows them the state beside working answer controls, and everyone else the
// state alone. One set of words for web and the phone.

/** The state's name wherever a decision's status shows. */
export const CHECKING_LABEL = "With its readers";

/** What happens next, for a surface that has room for one line. */
export const CHECKING_NEXT = "Two readers are still checking it. Nobody is told until both pass, but the people it asks can answer it now.";

export const isCheckingDecision = (d: { status?: string } | null | undefined): boolean => d?.status === "checking";

/** Whether a card still with its readers takes this person's answer: only the people it asks do (convex openToAnswer). */
export const checkingAnswerableBy = (d: { status?: string; user_id?: unknown; asked_user_ids?: readonly unknown[] } | null | undefined, userId: unknown): boolean =>
  !!d && isCheckingDecision(d) && !!userId && (d.asked_user_ids ?? [d.user_id]).some((id) => String(id) === String(userId));
