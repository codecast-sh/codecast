// The pull requests a session shepherds, folded for its inbox card and thread panel
// (conversations.pr_status). The first is the card's own, as ever, so an older
// client reads it unchanged; every other open one rides in `others`, the last opened first. That order is the
// pull requests' own and never moves: ordering by the last update would rewrite the card on every check run.
// One home: nothing else on the row repeats them.

import type { Id } from "../_generated/dataModel";
import { foldShepherdState } from "./gitRefs";
import { isWatched, type WakeRow } from "./shepherdRows";

type PR = WakeRow;

export const OTHERS_MAX = 20;

/** A watched pull request (lib/shepherdRows) says when its owner's machine last looked and why it cannot; one the App serves says nothing. */
export type CardWatch = { looked_at: number; problem?: "signed_out" | "no_access" | "not_found" | "rate_limited" };
export type CardPull = { pr_id: Id<"pull_requests"> | Id<"watched_pull_requests">; repository: string; number: number; title: string; state: string; watch?: CardWatch };
export type CardStatus = CardPull & { at: number; others?: CardPull[] };

const line = (pr: PR): CardPull => ({
  pr_id: pr._id,
  repository: pr.repository,
  number: pr.number,
  title: pr.title,
  state: pr.shepherd_state ?? foldShepherdState(pr),
  ...(isWatched(pr as any) ? { watch: { looked_at: (pr as any).looked_at, ...((pr as any).problem ? { problem: (pr as any).problem } : {}) } } : {}),
});

/** An open pull request wins over a merged one; none at all is no status. */
export function cardStatus(prs: PR[], at: number): CardStatus | null {
  const byNewest = [...prs].sort((a, b) => b.updated_at - a.updated_at);
  const open = byNewest.filter((pr) => pr.state === "open");
  const chosen = open[0] ?? byNewest[0];
  if (!chosen) return null;
  const others = open
    .slice(1)
    .sort((a, b) => b.created_at - a.created_at || b.number - a.number || String(a._id).localeCompare(String(b._id)))
    .slice(0, OTHERS_MAX)
    .map(line);
  return { ...line(chosen), at, ...(others.length ? { others } : {}) };
}

/**
 * The card without the pull requests its owner's own machine watches: for a viewer who does not read the session's
 * content (a summary, a share link). The first one left takes the lead.
 */
export function withoutWatched(status: CardStatus): CardStatus | undefined {
  const { at, others, ...lead } = status;
  const [first, ...rest] = [lead, ...(others ?? [])].filter((l) => !l.watch);
  return first ? { ...first, at, ...(rest.length ? { others: rest } : {}) } : undefined;
}

const sameLine = (a: CardPull, b: CardPull) =>
  String(a.pr_id) === String(b.pr_id) && a.state === b.state && a.title === b.title && a.number === b.number && a.repository === b.repository
  && a.watch?.looked_at === b.watch?.looked_at && a.watch?.problem === b.watch?.problem;

/** Did anything the card shows change? `at` alone is not a change. */
export function sameCardStatus(current: CardStatus | undefined, next: CardStatus): boolean {
  if (!current || !sameLine(current, next)) return false;
  const [a, b] = [current.others ?? [], next.others ?? []];
  return a.length === b.length && a.every((x, i) => sameLine(x, b[i]));
}
