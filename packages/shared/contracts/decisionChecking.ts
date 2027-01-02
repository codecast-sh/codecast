// A decision card posted with a page waits in `checking` while two independent
// readers read it (convex lib/cardReaders.ts). The readers advise its asker and
// hold the card out of queues and notifications until they pass it, but they
// never hold its own people back: a person the card asks may answer it at any
// point, whatever its readers said or whether they finished. Everyone else waits
// until it passes. One set of words for web and the phone.

import { untilTime } from "./decisionUntil";

/** Whether a card waits for its readers before a person sees it: every card with a page does, whatever its kind. A card
 *  with no page, a `--run` permission and a trial's card go straight through. The one rule for the CLI, which starts the
 *  readers, and the server, which holds the card for them (convex readCheckApplies). */
export const cardNeedsReaders = (c: { report_slug?: string; run?: boolean; trial?: boolean }): boolean => !!c.report_slug && !c.run && !c.trial;

/** The state's name wherever a decision's status shows. */
export const CHECKING_LABEL = "With its readers";

const NEXT = "It opens for an answer once both pass; otherwise it goes back to its agent to fix.";
const YOURS = "It asks you, so your answer counts now.";

/** What a card with its readers waits on and what happens next, in the line under its label. `mine`: the viewer is one
 *  of the people it asks, who may answer now. While a daily limit holds its readers back (`read_waits_until`), it
 *  says so and when they go on, on the viewer's own clock. */
export function checkingNote(d: Pick<CardReadMarks, "read_waits_until">, mine: boolean, timeZone?: string): string {
  const held = d.read_waits_until ? `A daily limit is reached, so they go on after ${untilTime(d.read_waits_until, timeZone)}.` : "";
  return [mine ? "Its readers have not both passed it yet." : "Two readers check it first.", held, mine ? YOURS : NEXT].filter(Boolean).join(" ");
}

/** A card shown to its people without its readers' pass (convex cardRescue.ts), because nobody was left to fix it or to
 *  read it: `unread`, no reader finished; `refused`, a reader asked for changes nobody made. */
export type Unpassed = { why: "unread" | "refused"; at: number };

/** What a card's row says about its reading (convex cardRescue.ts): shown to its people without its readers' pass, or
 *  held back by a daily limit that resets at `read_waits_until`, 0 or none when none does. */
export type CardReadMarks = { unpassed?: Unpassed; read_waits_until?: number };

export const UNPASSED_LABEL = "Not passed by its readers";

export const unpassedNote = (u: Pick<Unpassed, "why">): string =>
  u.why === "refused"
    ? "They found problems and no agent fixed them. Read what they found before you answer."
    : "They could not finish reading it, so its claims are unchecked.";

export const isCheckingDecision = (d: { status?: string } | null | undefined): boolean => d?.status === "checking";

/** Whether a card takes an answer from this person now: any open card from anyone the answer paths admit while it waits
 *  (`pending`), and a card still with its readers from the people it asks (asked_user_ids, else its owner). */
export function takesAnswerFrom(
  d: { status?: string; asked_user_ids?: ReadonlyArray<unknown>; user_id?: unknown },
  userId: unknown,
): boolean {
  if (d.status === "pending") return true;
  if (d.status !== "checking" || !userId) return false;
  return (d.asked_user_ids ?? [d.user_id]).some((id) => String(id) === String(userId));
}

/** Whether a signed-in person may resolve this card: anyone in its people set (asked_user_ids), else the legacy owner. The one
 *  rule the server judges an answer by and a screen shows its buttons by, so a button is never offered that the server turns away. */
export function personMayResolve(row: { user_id?: unknown; asked_user_ids?: ReadonlyArray<unknown> }, userId: unknown): boolean {
  if (!userId) return false;
  if (row.asked_user_ids !== undefined) return row.asked_user_ids.some((id) => String(id) === String(userId));
  return String(row.user_id ?? "") === String(userId);
}
