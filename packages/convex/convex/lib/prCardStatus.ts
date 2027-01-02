// The pull requests a session shepherds, folded for its inbox card and thread panel
// (conversations.pr_status). The first is the card's own, so an older client reads it unchanged; every other open
// one rides in `others`, the last opened first. The card's own is the one that most needs somebody (contracts
// shepherdNeed, the order the web's chip reads too), the last opened among equals. Both orders move only when a
// state does: ordering by the last update would rewrite the card, and every card drawn from it, on every check run
// and comment on any of the pull requests.
// One home: nothing else on the row repeats them.

import type { Id } from "../_generated/dataModel";
import { foldShepherdState } from "./gitRefs";
import { shepherdNeed, watchedNeed } from "@codecast/shared/contracts/shepherdNeed";
import { watchNeedsPerson, type WatchCard } from "@codecast/shared/contracts/watchedPr";
import { isWatched, type WakeRow } from "./shepherdRows";

type PR = WakeRow;

export const OTHERS_MAX = 20;

/**
 * A pull request the App serves carries its team, which decides who reads its line. A watched one (lib/shepherdRows) has
 * none: only the session's own person reads it. It says when its owner's machine last looked and why it cannot.
 */
export type CardPull = { pr_id: Id<"pull_requests"> | Id<"watched_pull_requests">; repository: string; number: number; title: string; state: string; team_id?: Id<"teams">; watch?: WatchCard };
export type CardStatus = CardPull & { at: number; others?: CardPull[] };

// What the card says of a pull request: the shepherd's own word for it, or draft when that word has nothing to fix
// or wait on (a draft that breaks still says so), so a draft ranks and draws as one.
const lineState = (pr: PR): string => {
  const word = pr.shepherd_state ?? foldShepherdState(pr);
  return pr.draft && pr.state === "open" && shepherdNeed(word) > 0 ? "draft" : word;
};

const watchOf = (row: { looked_at: number; problem?: WatchCard["problem"]; problem_device?: string; problem_at?: number }): WatchCard =>
  ({ looked_at: row.looked_at, ...(row.problem ? { problem: row.problem, ...(row.problem_device ? { device_id: row.problem_device } : {}), ...(row.problem_at != null ? { problem_at: row.problem_at } : {}) } : {}) });

/** How much a pull request needs somebody: a watched one its machine cannot read until the person signs gh in comes first, while that is still being said. */
const need = (pr: PR, at: number): number => watchedNeed(lineState(pr), isWatched(pr as any) && watchNeedsPerson(watchOf(pr as any), at));

const line = (pr: PR): CardPull => ({
  pr_id: pr._id,
  repository: pr.repository,
  number: pr.number,
  title: pr.title,
  state: lineState(pr),
  // The pull request's own team decides who reads its line (lib/access prStatusFor). A watched one has none.
  ...(pr.team_id ? { team_id: pr.team_id } : {}),
  ...(isWatched(pr as any) ? { watch: watchOf(pr as any) } : {}),
});

const newestOpened = (a: PR, b: PR) => b.created_at - a.created_at || b.number - a.number || String(a._id).localeCompare(String(b._id));

/** An open pull request wins over a merged one, and the one that most needs somebody over the rest; none at all is no status. */
export function cardStatus(prs: PR[], at: number): CardStatus | null {
  const open = prs.filter((pr) => pr.state === "open").sort((a, b) => need(a, at) - need(b, at) || newestOpened(a, b));
  // With none open, the last to end.
  const chosen = open[0] ?? [...prs].sort((a, b) => b.updated_at - a.updated_at)[0];
  if (!chosen) return null;
  const others = open
    .filter((pr) => pr !== chosen)
    .sort(newestOpened)
    .slice(0, OTHERS_MAX)
    .map(line);
  return { ...line(chosen), at, ...(others.length ? { others } : {}) };
}

const sameLine = (a: CardPull, b: CardPull) =>
  String(a.pr_id) === String(b.pr_id) && String(a.team_id) === String(b.team_id) && a.state === b.state && a.title === b.title && a.number === b.number && a.repository === b.repository
  && a.watch?.looked_at === b.watch?.looked_at && a.watch?.problem === b.watch?.problem && a.watch?.device_id === b.watch?.device_id && a.watch?.problem_at === b.watch?.problem_at;

/** Did anything the card shows change? `at` alone is not a change. */
export function sameCardStatus(current: CardStatus | undefined, next: CardStatus): boolean {
  if (!current || !sameLine(current, next)) return false;
  const [a, b] = [current.others ?? [], next.others ?? []];
  return a.length === b.length && a.every((x, i) => sameLine(x, b[i]));
}
