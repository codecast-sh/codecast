// The Answered view's reads past its live rows, apart from React: the walk back
// through older pages (convex decisionTeamList.listAnsweredPage) and the search
// by words (searchAnswered). hooks/useAnsweredHistory runs them for the page.
//
// Each read writes into sessionDecisions, the rows' one home, with the scope it
// answers for. A prune's exclude lifts only for a later push that carries the
// row inside its own scope, so a read's scope always holds the rows it sent:
// that is how a card a live feed pruned comes back when a read brings it.
import { ANSWERED_WINDOW_MS, CLOCK_MARGIN_MS, mayBeInWeek } from "@codecast/shared/contracts/answeredWindow";
import { useInboxStore, type SessionDecisionItem } from "../../store/inboxStore";
import { holdAnswersSince, holdOlderAnswers } from "./answeredHeld";

export type AnsweredPage = { page: SessionDecisionItem[]; isDone: boolean; continueCursor: string };

const answeredAt = (d: SessionDecisionItem) => d.resolved_at ?? d.created_at;

/** The live team feed's answer (convex decisionTeamList.listForTeam with `reach`). */
export type LiveAnswers = { rows: SessionDecisionItem[]; capped: boolean };

/** How far back a live push goes, by the answers it sent. It covers its whole week (-Infinity) unless it stopped at its
 *  cap: then it covers what is newer than the oldest answer it sent, or nothing (Infinity) when the viewer may read none. */
export function liveReach({ rows, capped }: LiveAnswers): number {
  if (!capped) return -Infinity;
  return rows.reduce((oldest, r) => (r.status === "answered" ? Math.min(oldest, answeredAt(r)) : oldest), Infinity);
}

/** One walk back through a workspace's answers. `before` is held for every page, so each continues the same read;
 *  `upper` is the oldest answer the pages so far sent, or until one has, `before` (Infinity for a walk from the newest). */
export type AnsweredWalk = { workspace: string; before: number; cursor: string | null; upper: number; done: boolean };

/** Start where the live rows end: `reach` is how far back they go (liveReach), Infinity when nothing says. */
export function startWalk(workspace: string, now: number, reach: number): AnsweredWalk {
  if (reach === Infinity) {
    // From the newest answer, the clock margin above now so none is missed whatever the server's clock says. What is
    // answered from about now on is the live feed's to send, and stays held once that feed leaves it.
    holdAnswersSince(workspace, now - CLOCK_MARGIN_MS);
    return { workspace, before: now + CLOCK_MARGIN_MS, cursor: null, upper: Infinity, done: false };
  }
  // A capped feed ends at its oldest answer, and one answered in the same millisecond may be past the cap, so the walk
  // reads that millisecond too. Otherwise it starts above the week's edge by the clock margin, so its first page starts
  // inside the week whatever the server's clock says. An answer both reads send is one row by its id. What the live
  // feed leaves from here on, aged out or pushed past the cap, stays held for this window (lib/decisions/answeredHeld).
  const before = Math.max(now - ANSWERED_WINDOW_MS + CLOCK_MARGIN_MS, reach + 1);
  holdAnswersSince(workspace, before);
  return { workspace, before, cursor: null, upper: before, done: false };
}

/** The arguments of the walk's next page. */
export const olderPageArgs = (w: AnsweredWalk, numItems: number) => ({ workspace: w.workspace, before: w.before, paginationOpts: { numItems, cursor: w.cursor } });

/** What an older page answers for: the rows it sent, and the workspace's answers strictly between the oldest of them and
 *  the oldest the pages before it sent. The page scanned every answer in that range, so one it left out is not the
 *  viewer's to see. An answer at either edge it did not send is another page's, or nobody's to drop. The last page
 *  answers for everything older; a page that sent nothing answers for nothing. A walk from the newest answer has no page
 *  before its first (`upper` is Infinity): that one answers from the newest row it sent, since an answer that landed
 *  while it read is the live feed's. */
export function olderPageScope(workspace: string, upper: number, res: AnsweredPage) {
  const sent = new Set(res.page.map((r) => String(r._id)));
  const oldest = res.page.length ? Math.min(...res.page.map(answeredAt)) : undefined;
  const from = upper < Infinity ? upper : Math.max(-Infinity, ...res.page.map(answeredAt));
  const lower = res.isDone ? -Infinity : oldest ?? from;
  return (r: SessionDecisionItem) => {
    if (r.team_workspace !== workspace || r.status !== "answered") return false;
    if (sent.has(String(r._id))) return true;
    const at = answeredAt(r);
    return at > lower && at < from;
  };
}

/** Put an older page in the store and return the walk past it. */
export function applyOlderPage(w: AnsweredWalk, res: AnsweredPage): AnsweredWalk {
  holdOlderAnswers(res.page.map((r) => String(r._id)));
  useInboxStore.getState().syncTable("sessionDecisions", res.page, { isDelta: true, pruneAbsentScope: olderPageScope(w.workspace, w.upper, res) });
  const upper = res.page.length ? Math.min(w.upper, ...res.page.map(answeredAt)) : w.upper;
  return { ...w, cursor: res.continueCursor, upper, done: res.isDone };
}

/** How far back the walk has read: an answer from here on is part of an unbroken run back from today. */
export const walkReachedBack = (w: AnsweredWalk): number => (w.done ? -Infinity : w.upper);

/** Put a page of search hits in the store; returns their ids. A hit answers for itself alone: the search vouches for
 *  nothing it did not send. */
export function applySearchPage(res: AnsweredPage): string[] {
  const ids = res.page.map((r) => String(r._id));
  holdOlderAnswers(ids);
  const sent = new Set(ids);
  if (res.page.length) useInboxStore.getState().syncTable("sessionDecisions", res.page, { isDelta: true, pruneAbsentScope: (r: SessionDecisionItem) => sent.has(String(r._id)) });
  return ids;
}

/** Whether the unsearched Answered view draws a row: every answer the live rows cover (`reach`, liveReach), and an older one
 *  once the walk has read back to it, so a card a search brought from further back waits for the walk. */
export const answeredInView = (d: SessionDecisionItem, reachedBack: number, reach: number, now: number) =>
  d.status !== "answered" || answeredAt(d) >= reachedBack || (answeredAt(d) >= reach && mayBeInWeek(d, now));
