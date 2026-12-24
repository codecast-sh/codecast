// The other open pull requests a session shepherds, as the card draws them.
//
// The server writes them inside the session's pr_status (`others`, the last
// opened first, at most 20), beside the one primary the card always showed. A card
// reads them here as linked pull requests, so the chips, the "+N" and its list
// are the ones the linked pull requests already use and nothing draws twice.
import type { LinkedPr, LinkedPrState } from "./sessionPullRequests";

type StatusOthers = {
  pr_id: string;
  state: string;
  others?: readonly { pr_id: string; repository: string; number: number; title?: string; state: string }[];
};

/** What a wake signature holds of pr_status: the primary's number and state, and the others as a digest. */
export function prStatusSig(status: StatusOthers & { number: number }): string {
  const others = status.others;
  if (!others?.length) return `${status.number}:${status.state}`;
  let h = 0;
  for (const o of others) {
    const key = `${o.pr_id}:${o.state}:${o.title ?? ""}`;
    for (let i = 0; i < key.length; i++) h = (Math.imul(h, 31) + key.charCodeAt(i)) | 0;
  }
  return `${status.number}:${status.state}:${others.length}:${h}`;
}

const asState = (state: string): LinkedPrState => (state === "draft" || state === "merged" || state === "closed" ? state : "open");

/**
 * The pull requests to chip beside the session's primary one: its other open
 * ones first (the last opened first, as the server wrote them), then the linked ones the
 * session only touched. The primary (unless `keepPrimary`, for a card that draws no chip of its own for it) and any repeat are left out. With no others
 * the linked list comes back as it is.
 */
export function withShepherdOthers(status: StatusOthers | null | undefined, linked: readonly LinkedPr[], keepPrimary = false): readonly LinkedPr[] {
  const others = status?.others;
  if (!others?.length) return linked;
  const seen = new Set<string>(status && !keepPrimary ? [String(status.pr_id)] : []);
  const out: LinkedPr[] = [];
  for (const o of others) {
    if (seen.has(String(o.pr_id))) continue;
    seen.add(String(o.pr_id));
    out.push({ id: String(o.pr_id), repository: o.repository, number: o.number, state: asState(o.state), ci: null, tier: "committed", ...(o.title ? { title: o.title } : {}) });
  }
  for (const p of linked) {
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    out.push(p);
  }
  return out;
}
