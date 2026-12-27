// The Answered view's reads past its live week, apart from React: the walk back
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

/** One walk back through a workspace's answers. `before` is held for every page, so each continues the same read;
 *  `upper` is the oldest answer the pages so far sent, or `before` until one has. */
export type AnsweredWalk = { workspace: string; before: number; cursor: string | null; upper: number; done: boolean };

export function startWalk(workspace: string, now: number): AnsweredWalk {
  // Above the live week's edge by the clock margin, so the walk's first page starts inside the week whatever the
  // server's clock says, and an answer both reads send is one row by its id. What ages out of the week from here on
  // stays held for this window (lib/decisions/answeredHeld), so the live feed's moving edge leaves no answer to nobody.
  const before = now - ANSWERED_WINDOW_MS + CLOCK_MARGIN_MS;
  holdAnswersSince(workspace, before);
  return { workspace, before, cursor: null, upper: before, done: false };
}

/** The arguments of the walk's next page. */
export const olderPageArgs = (w: AnsweredWalk, numItems: number) => ({ workspace: w.workspace, before: w.before, paginationOpts: { numItems, cursor: w.cursor } });

/** What an older page answers for: the rows it sent, and the workspace's answers strictly between the oldest of them and
 *  the oldest the pages before it sent. The page scanned every answer in that range, so one it left out is not the
 *  viewer's to see. An answer at either edge it did not send is another page's, or nobody's to drop. The last page
 *  answers for everything older; a page that sent nothing answers for nothing. */
export function olderPageScope(workspace: string, upper: number, res: AnsweredPage) {
  const sent = new Set(res.page.map((r) => String(r._id)));
  const oldest = res.page.length ? Math.min(...res.page.map(answeredAt)) : undefined;
  const lower = res.isDone ? -Infinity : oldest ?? upper;
  return (r: SessionDecisionItem) => {
    if (r.team_workspace !== workspace || r.status !== "answered") return false;
    if (sent.has(String(r._id))) return true;
    const at = answeredAt(r);
    return at > lower && at < upper;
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
export const walkReachedBack = (w: AnsweredWalk | null): number => (!w || w.done ? -Infinity : w.upper);

/** Put a page of search hits in the store; returns their ids. A hit answers for itself alone: the search vouches for
 *  nothing it did not send. */
export function applySearchPage(res: AnsweredPage): string[] {
  const ids = res.page.map((r) => String(r._id));
  holdOlderAnswers(ids);
  const sent = new Set(ids);
  if (res.page.length) useInboxStore.getState().syncTable("sessionDecisions", res.page, { isDelta: true, pruneAbsentScope: (r: SessionDecisionItem) => sent.has(String(r._id)) });
  return ids;
}

/** Whether the unsearched Answered view draws a row: every answer the live week may hold, and an older one once the walk
 *  has read back to it, so a card a search brought from further back waits for the walk. */
export const answeredInView = (d: SessionDecisionItem, reachedBack: number, now: number) =>
  d.status !== "answered" || answeredAt(d) >= reachedBack || mayBeInWeek(d, now);
