// The pull requests a session shepherds, as the card reads them.
//
// The server writes them inside the session's pr_status: the primary, and `others`
// (the other open ones, the last opened first, at most 20). Each line's `state` is
// the shepherd's own word for it (failing checks, changes requested, a conflict,
// waiting on a review...), so the card can tell which one needs something. A card
// reads them as linked pull requests (lib/prCardChoice picks the one it draws), so
// the chips, the "+N" and its list are the ones the linked pull requests already
// use and nothing draws twice.
import type { LinkedPr, LinkedPrState } from "./sessionPullRequests";

type Line = { pr_id: string; repository: string; number: number; title?: string; state: string };
export type StatusOthers = Line & { others?: readonly Line[] };

/** A session's pull request status (conversations.pr_status) as the store holds it: the primary, and the session's other open ones in `others`. */
export type PrStatus = Line & { at: number; others?: Line[] };

/** What a wake signature holds of pr_status: the primary's number and state, and the others, state and title included, as a digest. */
export function prStatusSig(status: { number: number; state: string; others?: readonly { pr_id: string; state: string; title?: string }[] }): string {
  const others = status.others;
  if (!others?.length) return `${status.number}:${status.state}`;
  let h = 0;
  for (const o of others) {
    const key = `${o.pr_id}:${o.state}:${o.title ?? ""}`;
    for (let i = 0; i < key.length; i++) h = (Math.imul(h, 31) + key.charCodeAt(i)) | 0;
  }
  return `${status.number}:${status.state}:${others.length}:${h}`;
}

/** The coarse life of a shepherd's word: draft, merged or closed, else open. */
export const asState = (state: string): LinkedPrState => (state === "draft" || state === "merged" || state === "closed" ? state : "open");

const asLinked = (o: Line): LinkedPr => ({ id: String(o.pr_id), repository: o.repository, number: o.number, state: asState(o.state), ci: null, tier: "committed", face: o.state, ...(o.title ? { title: o.title } : {}) });

/** The session's shepherded pull requests as linked ones: the primary first, then its others in the server's order. */
export function shepherdLines(status: StatusOthers | null | undefined): LinkedPr[] {
  return status ? [asLinked(status), ...(status.others ?? []).map(asLinked)] : [];
}
