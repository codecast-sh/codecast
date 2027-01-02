import { useCallback, useMemo } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore, type SessionDecisionItem } from "../store/inboxStore";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useSyncCollection } from "./useSyncCollection";
import { useWatchEffect } from "./useWatchEffect";
import { useLineSpaceKeys } from "./useLineSpace";
import { useActiveWorkspaceKey } from "./useWorkspaceCollection";
import { isParkedDecision } from "@codecast/shared/contracts/decisionPark";
import { mayBePastWeek, pastQueueDay } from "@codecast/shared/contracts/answeredWindow";
import { olderAnswerHeld } from "../lib/decisions/answeredHeld";
import { type LiveAnswers, liveReach } from "../lib/decisions/answeredReads";

const api = _api as any;

// sessionDecisions is the one home of every decision row the web holds: the
// viewer's queue (cast decide: pending questions and a short window of
// resolved ones, listForUser) and the team's open line decisions
// (listOpenForLines, while the Line page is open). Both send a row the same
// way (convex decisionRowsForViewer), each prunes only the rows it answers
// for, and `in_queue` says which rows are the viewer's own (inViewerQueue).

/** The queue feed answers for every row in the viewer's queue, for one it holds there but for its ended session, for one
 *  the viewer parked, but a resolved one only for the day it sends it: past that, a row a team feed brought is that
 *  feed's (contracts/answeredWindow), so an older answer the Answered view read back stays. Also prune cached
 *  suggestions from older clients. */
export const queueFeedAnswersFor = (r: SessionDecisionItem, now: number) =>
  (r.in_queue !== false || r.asker_ended === true || isParkedDecision(r) || r.status === "suggested") && !(r.team_workspace && pastQueueDay(r, now));
export const QUEUE_SYNC = { isDelta: true, pruneAbsentScope: (r: SessionDecisionItem) => queueFeedAnswersFor(r, Date.now()) };

// useQueryNoThrow because the queue only enriches the inbox — the app must
// keep rendering if the function is missing (deploy gap) or errors.
export function useSyncSessionDecisions() {
  // One-time repair: before a prune's exclude yielded to a later push (platform engine `pruned`), a queue answer that
  // wrongly left out open line cards (superseded by a presenter prompt change, 2026-10-20) hid them from the Line's
  // decision inbox for good. Only this table's prunes tombstone it, and a cleared one brings a row back only when a
  // feed sends it again, so clearing them is safe; afterwards each prune's exclude carries `pruned` and needs none.
  useWatchEffect(() => { useInboxStore.getState().clearTombstones("sessionDecisions"); }, []);
  const { data: result } = useQueryNoThrow(api.sessionDecisions.listForUser, {});
  const syncTable = useInboxStore((s) => s.syncTable);

  useConvexSync(result, useCallback((data: any) => {
    if (!data) return;
    syncTable("sessionDecisions", data, QUEUE_SYNC);
  }, [syncTable]));
}

/** Feeder: the open line decisions of these workspaces (team or personal keys), every one the viewer can read, whoever
 *  it was asked of. The feed answers for the rows it brought that are not in the viewer's queue. */
export function useSyncTeamLineDecisions(workspaces: ReadonlyArray<string>) {
  const key = [...workspaces].sort().join(",");
  const args = useMemo(() => (key ? { workspaces: key.split(",") } : "skip"), [key]);
  const opts = useMemo(() => {
    const read = new Set(key.split(","));
    return { syncOpts: { isDelta: true, pruneAbsentScope: (r: SessionDecisionItem) => r.in_queue === false && !r.asker_ended && !!r.line_workspace && read.has(r.line_workspace) } };
  }, [key]);
  return useSyncCollection("sessionDecisions", api.sessionDecisions.listOpenForLines, args as any, opts);
}

/** The team feed answers for the workspace's rows outside the viewer's queue, and for any it brought once past the queue's
 *  day. An answer past its week, or past where a capped push ends (`reach`, liveReach), it drops too, unless this window holds it (lib/decisions/answeredHeld): read back by an
 *  older page or a search, or answered since the Answered view's walk started, which that walk's edge covers. */
export const teamFeedAnswersFor = (r: SessionDecisionItem, workspace: string | null, now: number, reach = -Infinity) =>
  !!workspace && r.team_workspace === workspace && ((r.in_queue === false && !r.asker_ended) || pastQueueDay(r, now))
  && !(r.status === "answered" && (mayBePastWeek(r, now) || (r.resolved_at ?? r.created_at) <= reach) && olderAnswerHeld(String(r._id), workspace, r.resolved_at ?? r.created_at));

/** Feeder: every decision of one workspace (a team's or the viewer's own) the viewer may read, the Decisions page's
 *  Team view; its open line decisions come from useSyncTeamLineDecisions beside it. The feed answers for the rows it
 *  brought that are not in the viewer's queue. `reach` is how far back its answers go (liveReach), null until it has
 *  answered. */
export function useSyncTeamDecisions(workspace: string | null) {
  const args = useMemo(() => (workspace ? { workspace, reach: true } : "skip"), [workspace]);
  const opts = useMemo(
    () => ({
      select: (res: LiveAnswers) => res?.rows,
      syncOpts: (res: LiveAnswers) => {
        const reach = liveReach(res);
        return { isDelta: true, pruneAbsentScope: (r: SessionDecisionItem) => teamFeedAnswersFor(r, workspace, Date.now(), reach) };
      },
    }),
    [workspace],
  );
  const feed = useSyncCollection("sessionDecisions", api.decisionTeamList.listForTeam, args as any, opts);
  const answer = feed.data as LiveAnswers | null | undefined;
  const reach = useMemo(() => (answer ? liveReach(answer) : null), [answer]);
  return { ...feed, reach };
}

/** Feeder (the sync host's): the open line decisions of every workspace the line reads, and the active one, so the
 *  Line's decision inbox paints from the store before its page mounts. */
export function useSyncLineDecisionsEverywhere() {
  const spaces = useLineSpaceKeys();
  const active = useActiveWorkspaceKey();
  const keys = useMemo(() => [...new Set([...spaces, ...(active ? [active] : [])])], [spaces, active]);
  useSyncTeamLineDecisions(keys);
}
