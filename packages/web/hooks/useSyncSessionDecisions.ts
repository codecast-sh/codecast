import { useCallback, useMemo } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore, type SessionDecisionItem } from "../store/inboxStore";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useSyncCollection } from "./useSyncCollection";
import { useWatchEffect } from "./useWatchEffect";
import { useLineSpaceKeys } from "./useLineSpace";
import { useActiveWorkspaceKey } from "./useWorkspaceCollection";

const api = _api as any;

// sessionDecisions is the one home of every decision row the web holds: the
// viewer's queue (cast decide: pending questions and a short window of
// resolved ones, listForUser) and the team's open line decisions
// (listOpenForLines, while the Line page is open). Both send a row the same
// way (convex decisionRowsForViewer), each prunes only the rows it answers
// for, and `in_queue` says which rows are the viewer's own (inViewerQueue).

/** The queue feed answers for every row in the viewer's queue, and for one it holds there but for its ended session. */
const QUEUE_SYNC = { isDelta: true, pruneAbsentScope: (r: SessionDecisionItem) => r.in_queue !== false || r.asker_ended === true };

// useQueryNoThrow because the queue only enriches the inbox — the app must
// keep rendering if the function is missing (deploy gap) or errors.
export function useSyncSessionDecisions() {
  // One-time repair: before a prune's exclude yielded to a later push (platform engine `pruned`), a queue answer that
  // wrongly left out open line cards (superseded by a presenter prompt change, 2026-10-20) hid them from the Line's
  // decision inbox for good. Only this table's prunes tombstone it, and a cleared one brings a row back only when a
  // feed sends it again, so clearing them is safe; afterwards each prune's exclude carries `pruned` and needs none.
  useWatchEffect(() => { useInboxStore.getState().clearTombstones("sessionDecisions"); }, []);
  const { data: result } = useQueryNoThrow(api.sessionDecisions.listForUser, {});
  // The viewer's decision threads with their unread (decisionThread.myThreads), so a decision's row shows its news.
  useSyncCollection("threadInbox", api.decisionThread.myThreads, {});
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

/** Feeder: every decision of one workspace (a team's or the viewer's own) the viewer may read, the Decisions page's
 *  Team view; its open line decisions come from useSyncTeamLineDecisions beside it. The feed answers for the rows it
 *  brought that are not in the viewer's queue. */
export function useSyncTeamDecisions(workspace: string | null) {
  const args = useMemo(() => (workspace ? { workspace } : "skip"), [workspace]);
  const opts = useMemo(
    () => ({ syncOpts: { isDelta: true, pruneAbsentScope: (r: SessionDecisionItem) => r.in_queue === false && !r.asker_ended && r.team_workspace === workspace } }),
    [workspace],
  );
  return useSyncCollection("sessionDecisions", api.decisionTeamList.listForTeam, args as any, opts);
}

/** Feeder: every decision bound to one task the viewer may read, whoever it was asked of (decisionTaskList.listForTask),
 *  so a task page opened directly draws a change held at a team's gate as its answer card (ct-108164). The feed
 *  answers for the task's rows that are not in the viewer's queue. Per view: it never gates on the sync host. */
export function useSyncTaskDecisions(taskId: string | null | undefined) {
  const args = useMemo(() => (taskId ? { task_id: taskId } : "skip"), [taskId]);
  const opts = useMemo(
    () => ({ syncOpts: { isDelta: true, pruneAbsentScope: (r: SessionDecisionItem) => r.task_id === taskId && r.in_queue === false && !r.asker_ended } }),
    [taskId],
  );
  return useSyncCollection("sessionDecisions", api.decisionTaskList.listForTask, args as any, opts);
}

/** Feeder (the sync host's): the open line decisions of every workspace the line reads, and the active one, so the
 *  Line's decision inbox paints from the store before its page mounts. */
export function useSyncLineDecisionsEverywhere() {
  const spaces = useLineSpaceKeys();
  const active = useActiveWorkspaceKey();
  const keys = useMemo(() => [...new Set([...spaces, ...(active ? [active] : [])])], [spaces, active]);
  useSyncTeamLineDecisions(keys);
}
