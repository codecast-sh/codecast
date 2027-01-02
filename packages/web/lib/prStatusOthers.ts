// The pull requests a session shepherds, as the card reads them.
//
// The server writes them inside the session's pr_status: the primary, and `others`
// (the other open ones, the last opened first, at most 20). Each line's `state` is
// the shepherd's own word for it (failing checks, changes requested, a conflict,
// waiting on a review...), so the card can tell which one needs something. A card
// reads them as linked pull requests (lib/prCardChoice picks the one it draws), so
// the chips, the "+N" and its list are the ones the linked pull requests already
// use and nothing draws twice.
import type { WatchCard } from "@codecast/shared/contracts/watchedPr";
import type { LinkedPr, LinkedPrState } from "./sessionPullRequests";

/** `watch` is set for a pull request this person's own machine watches (no GitHub App): when it last looked, and why it cannot. */
type Line = { pr_id: string; repository: string; number: number; title?: string; state: string; watch?: WatchCard };
export type StatusOthers = Line & { others?: readonly Line[] };

/** A session's pull request status (conversations.pr_status) as the store holds it: the primary, and the session's other open ones in `others`. */
export type PrStatus = Line & { at: number; others?: Line[] };

// A watched pull request's chip says why polling stopped, and "not checked lately" from the time of the last look,
// so both ride in the signature: a look is written at most every 10 minutes, which is as often as the card wakes for it.
const watchKey = (w: WatchCard | undefined) => (w ? `:w${w.looked_at}${w.problem ?? ""}${w.device_id ?? ""}${w.problem_at ?? ""}` : "");

/** What a wake signature holds of pr_status: the primary's number and state, and the others, state and title included, as a digest. */
export function prStatusSig(status: { number: number; state: string; watch?: WatchCard; others?: readonly { pr_id: string; state: string; title?: string; watch?: WatchCard }[] }): string {
  const others = status.others;
  const own = `${status.number}:${status.state}${watchKey(status.watch)}`;
  if (!others?.length) return own;
  let h = 0;
  for (const o of others) {
    const key = `${o.pr_id}:${o.state}:${o.title ?? ""}${watchKey(o.watch)}`;
    for (let i = 0; i < key.length; i++) h = (Math.imul(h, 31) + key.charCodeAt(i)) | 0;
  }
  return `${own}:${others.length}:${h}`;
}

/** The coarse life of a shepherd's word: draft, merged or closed, else open. */
export const asState = (state: string): LinkedPrState => (state === "draft" || state === "merged" || state === "closed" ? state : "open");

const asLinked = (o: Line): LinkedPr => ({ id: String(o.pr_id), repository: o.repository, number: o.number, state: asState(o.state), ci: null, tier: "committed", face: o.state, ...(o.title ? { title: o.title } : {}), ...(o.watch ? { watch: o.watch } : {}) });

/** The session's shepherded pull requests as linked ones: the primary first, then its others in the server's order. */
export function shepherdLines(status: StatusOthers | null | undefined): LinkedPr[] {
  return status ? [asLinked(status), ...(status.others ?? []).map(asLinked)] : [];
}
