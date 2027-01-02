// The one pull request a session's card draws, and the count of the rest.
//
// A session can shepherd, and link, several pull requests. The inbox is for
// scanning, so its card wears a single chip: the one that most needs something,
// then "+N", which opens the whole list in the same order. Pure: the card, the
// map card and the thread panel all read it.
import { watchedNeed } from "@codecast/shared/contracts/shepherdNeed";
import { watchNeedsPerson } from "@codecast/shared/contracts/watchedPr";
import { shepherdLines, type StatusOthers } from "./prStatusOthers";
import { showsCi, type LinkedPr } from "./sessionPullRequests";

/** The state a pull request's chip is drawn in (lib/prStateGlyph): the shepherd's word when the server wrote one, else what the row's checks say. */
export function prFaceKey(pr: LinkedPr): string {
  if (pr.face) return pr.face;
  if (!showsCi(pr)) return pr.state;
  if (pr.ci === "failure") return "ci_red";
  if (pr.ci === "pending" && pr.state === "open") return "ci_pending";
  return pr.state;
}

/**
 * How much a pull request needs, 0 (breaks) to 4 (settled): the order the server picks the card's primary by (contracts shepherdNeed).
 * A watched one whose problem nobody repeated for half an hour is a machine gone off, which needs nobody: `now` is read only for one that has a problem.
 */
export const prNeed = (pr: LinkedPr, now?: number): number => watchedNeed(prFaceKey(pr), pr.watch?.problem ? watchNeedsPerson(pr.watch, now) : false);

export type CardPrs = {
  /** The one the card draws. */
  lead: LinkedPr | null;
  /** All of them, the lead included, most in need first: the list behind the count. */
  all: readonly LinkedPr[];
  /** What the count says: the pull requests behind the lead. */
  more: number;
};

/**
 * Every pull request of a session in one order, the shepherd's primary, then its others, then the linked ones
 * (lib/sessionPullRequests), each once. Where two need the same, the order they came in holds. `skipPrimary`: the card
 * already draws the primary as its ship chip, so it is neither drawn nor counted again (nor is its linked copy).
 */
export function chooseCardPrs(status: StatusOthers | null | undefined, linked: readonly LinkedPr[], skipPrimary = false): CardPrs {
  const seen = new Set<string>(status && skipPrimary ? [String(status.pr_id)] : []);
  const all: LinkedPr[] = [];
  for (const pr of [...shepherdLines(status), ...linked]) {
    if (seen.has(pr.id)) continue;
    seen.add(pr.id);
    all.push(pr);
  }
  // Array.prototype.sort is stable: equal needs keep the order above.
  all.sort((a, b) => prNeed(a) - prNeed(b));
  return { lead: all[0] ?? null, all, more: Math.max(0, all.length - 1) };
}
