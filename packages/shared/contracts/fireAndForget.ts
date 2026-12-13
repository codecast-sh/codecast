// Fire and forget (docs/architecture/fire-and-forget.md): a person hands a
// session a change and never sees it again unless it needs them. The session
// makes the change, ships it through the repository's default flow and stays
// with it until production carries it; the flow then retires it.
//
// Out of sight is a Close the machine made at birth (closedSession
// isClosedHidden): the stash and close stamps are equal and hidden. Every way a
// closed session comes back applies unchanged: a declared block, a stall, a
// turn the settle classifier reads as asking, a person's own send. Unlike an
// ordinary close it does not come back when it ends done (closeReturnsOnDone),
// since done is the success it was started for, and while the birth stamp
// holds it is in no list at all, retired or not (isFireAndForgetHidden).
import { unattendedGuidance } from "./unattended";

export type FireAndForgetRow = {
  fire_and_forget?: boolean | null;
  inbox_closed_at?: number | null;
  inbox_stashed_at?: number | null;
  inbox_stash_hidden?: boolean | null;
};

/** The hide a fire-and-forget session is born with: a Close and a hidden stash, stamped together. */
export function fireAndForgetBirthFields(now: number): { inbox_closed_at: number; inbox_stashed_at: number; inbox_stash_hidden: true } {
  return { inbox_closed_at: now, inbox_stashed_at: now, inbox_stash_hidden: true };
}

/**
 * Whether a fire-and-forget session is still out of sight as it was born: in no inbox list, the stashed and retired
 * ones included. Anything that brought it back cleared the stash (a block, a stall, an ask, a person's send), and a
 * person's own stash or close stamps anew, so from then on it lists like any session.
 */
export function isFireAndForgetHidden(row: FireAndForgetRow): boolean {
  return !!row.fire_and_forget && !!row.inbox_stash_hidden && row.inbox_closed_at != null && row.inbox_closed_at === row.inbox_stashed_at;
}

/** What a fire-and-forget session is told after the person's request. */
export function fireAndForgetGuidance(startedBy = "a person"): string {
  return [
    "## Fire and forget",
    "",
    `${startedBy} started this session fire and forget: they will not look at it again unless it needs them. Your job is the whole path: make the change, prove it works, and ship it to production yourself.`,
    "",
    "- Ship through the repository's default flow with `cast flow run` once the change is done and verified. Never open a pull request or push the default branch by hand unless the repository's own instructions say that is how a change ships.",
    "- The run hands you what its checks and reviewer find as your next turn. Fix it and end the turn; the run carries on by itself.",
    "- While the run carries the change, pin `cast state --status dormant` naming the run, so nobody is asked about it.",
    "- Stay with it until production carries the change. If the flow stops short of production, take it the rest of the way the repository's instructions say a change reaches production, and wait until it is live; where they reserve that deploy for a person, end once it is merged and say production waits on that deploy.",
    "- When the change is live, pin `cast state --status done` with what shipped. That ends the work quietly: the run retires this session.",
    "- Come back to the person only with `cast state --status blocked`, saying what you need: the run failed and you cannot fix it, the request turned out to need no change or cannot be done as asked, or a choice that is genuinely theirs (queue it with `cast decide` and end the turn). Blocked is the one way they see this session again, so every other turn ends with a pin of its own.",
    "",
    unattendedGuidance(startedBy),
  ].join("\n");
}

/** The person's request, then how a fire-and-forget session works. */
export function applyFireAndForget(prompt: string, startedBy?: string): string {
  return `${prompt.trimEnd()}\n\n${fireAndForgetGuidance(startedBy)}`;
}
