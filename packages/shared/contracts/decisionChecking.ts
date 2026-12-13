// A decision card posted with a page waits in `checking` while two independent
// readers read it (convex lib/cardReaders.ts). Nobody answers it yet: the server
// refuses an answer, so every surface shows the state and no answer controls.
// One set of words for web and the phone.

/** The state's name wherever a decision's status shows. */
export const CHECKING_LABEL = "With its readers";

/** What happens next, for a surface that has room for one line. */
export const CHECKING_NEXT = "Two readers check it first. It opens for an answer once both pass; otherwise it goes back to its agent to fix.";

export const isCheckingDecision = (d: { status?: string } | null | undefined): boolean => d?.status === "checking";
