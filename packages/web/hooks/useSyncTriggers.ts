// Triggers (agent_tasks) — store-fed. Mount useSyncTriggers once app-wide
// (DashboardSyncEffects); every surface reads store.agentTasks through the
// readers below.
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useConvex } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { FINISHED_HISTORY_CAP } from "@codecast/shared/contracts";
import { useInboxStore, isConvexId } from "../store/inboxStore";
import { ARMED_STATUSES, foreignTriggerConvIds, mergeTriggerRosters, type TaskRow } from "../components/triggerTasks";
import { makeCollectionSig } from "../store/wakeSig";
import { useSyncCollection, keyRowsBy } from "./useSyncCollection";
import { useCollectionRows } from "./useCollectionRows";
import { useStoredQuery } from "./useStoredQuery";
import { useOneShotReader, type OneShotReader } from "./useOneShotReader";
import { useServerAuthSettled, useServerIdentityLost } from "./useServerAuthSettled";
import { useTabVisible } from "./usePagePresence";

const api = _api as any;

// What the trigger feeder asks for: the armed triggers and a short tail of
// finished ones. Every run of a recurring trigger changes its row, and a
// subscription to the complete set re-sent all of it each time (2,568 rows,
// 9.4 MB, about once a minute on a busy account). On web the finished history
// stays in the store: this feed is a delta, an armed row it stops returning
// is checked by id (verifyMissingArmed), and the triggers page reads the
// whole set each time it comes on screen (useSyncTriggerHistory). The phone narrows the same way but keeps no
// history (setTriggerFeedArgs), so its answer is a plain snapshot. Every
// caller shares these args, so a platform still holds one subscription.
const RECENT_FINISHED = 50;
let feed: { args: { recent_finished?: number }; keepHistory: boolean } = { args: { recent_finished: RECENT_FINISHED }, keepHistory: true };
export function setTriggerFeedArgs(args: { recent_finished?: number }): void {
  feed = { args, keepHistory: false };
}

// An armed trigger missing from the answer either finished outside the recent
// tail (the tail is newest by creation, not by finish) or is gone. One fetch
// says which: a finished row is kept as history, a gone one leaves the store.
// With `finishedSince`, a finished row created after it is checked too: the
// answer covers that stretch, so a row it lacks there was deleted elsewhere.
const verifying = new Set<string>();
export function verifyMissingArmed(convex: OneShotReader, rows: any[], finishedSince = Infinity): void {
  const sent = new Set(rows.map((r) => String(r._id)));
  const cached = (useInboxStore.getState() as any).agentTasks as Record<string, any>;
  for (const id in cached) {
    if (sent.has(id) || verifying.has(id) || !isConvexId(id)) continue;
    if (!ARMED_STATUSES.has(cached[id]?.status) && !(cached[id]?._creationTime > finishedSince)) continue;
    verifying.add(id);
    convex.query(api.agentTasks.webGet, { id })
      .then((row: any) => {
        const store = useInboxStore.getState();
        if (row) store.syncRecord("agentTasks", id, row);
        else store.dropRows("agentTasks", [id]);
      })
      .catch(() => {})
      .finally(() => verifying.delete(id));
  }
}

/** Feeder: the viewer's armed triggers and recent finished ones (see above). */
export function useSyncTriggers(enabled = true) {
  const convex = useConvex();
  const keepHistory = useMemo(() => ({
    syncOpts: { isDelta: true },
    select: (rows: any[]) => {
      if (Array.isArray(rows)) verifyMissingArmed(convex, rows);
      return rows;
    },
  }), [convex]);
  return useSyncCollection("agentTasks", api.agentTasks.webList, enabled ? feed.args : "skip", feed.keepHistory ? keepHistory : undefined);
}

const finishedRows = (rows: any[]) => rows.filter((r) => !ARMED_STATUSES.has(r.status));

/** Whether these rows hold a history the server cut at FINISHED_HISTORY_CAP.
 *  Cancelled triggers count toward the cap, as they do on the server, though
 *  the page's History leaves them out. The feeder and the page both ask this. */
export const isHistoryCut = (rows: any[]) => finishedRows(rows).length >= FINISHED_HISTORY_CAP;

/** The oldest creation time a cut history answer reaches back to, or null
 *  when the answer is the whole history. */
export function cappedHistorySince(rows: any[]): number | null {
  return isHistoryCut(rows) ? Math.min(...finishedRows(rows).map((r) => r._creationTime)) : null;
}

/** Read the viewer's whole trigger history once and file it. Finished rows
 *  only: the feeder owns the armed ones, and its answer may be newer than this
 *  one. A cached row the answer should have held is checked by id, so one
 *  deleted elsewhere leaves the store. `current` says whether the answer may
 *  still be applied when it lands. Resolves whether it was. */
export async function readTriggerHistory(read: OneShotReader, convex: OneShotReader, current: () => boolean): Promise<boolean> {
  const rows = await read.query(api.agentTasks.webList, {});
  if (!Array.isArray(rows) || !current()) return false;
  useInboxStore.getState().syncTable("agentTasks", finishedRows(rows), { isDelta: true });
  verifyMissingArmed(convex, rows, cappedHistorySince(rows) ?? -Infinity);
  return true;
}

// A page left and shown again sooner than this keeps the history it read.
const HISTORY_FRESH_MS = 60_000;

/** The viewer's finished triggers, read each time a page that lists them comes
 *  on screen. Never a subscription: the tab shell keeps the page mounted, and
 *  every run of every trigger then re-sent the whole history (7.4 MB on a busy
 *  account) over the socket everything else waits on. What finishes while the
 *  page is open arrives through the feeder. */
export function useSyncTriggerHistory() {
  const convex = useConvex();
  const reader = useOneShotReader();
  const settled = useServerAuthSettled();
  const lostRef = useRef(false);
  lostRef.current = useServerIdentityLost();
  const onScreen = useTabVisible();
  const readAt = useRef(-Infinity);
  // eslint-disable-next-line no-restricted-syntax -- one-shot history read; the feeder is the live path
  useEffect(() => {
    if (!settled || !onScreen || Date.now() - readAt.current < HISTORY_FRESH_MS) return;
    let shown = true;
    readTriggerHistory(reader, convex, () => shown && !lostRef.current)
      .then((applied) => { if (applied) readAt.current = Date.now(); })
      .catch((err: unknown) => { console.warn("[useSyncTriggerHistory] read failed", err); });
    return () => { shown = false; };
  }, [settled, onScreen, reader, convex]);
}

// The fields trigger surfaces render; a change to anything else on the row
// (lease stamps, retry counters) doesn't wake them.
export const triggerSig = (t: any) =>
  `${t.status}|${t.canceled_on_kill_at ?? 0}|${t.run_at ?? 0}|${t.last_run_at ?? 0}|${t.run_count ?? 0}|${t.display_title ?? t.title}|${t.display_summary ?? ""}|${t.last_run_needs_attention ? 1 : 0}|${t.last_run_failed ? 1 : 0}|${t.last_run_summary ?? ""}|${t.last_run_conversation_id ?? ""}|${t.schedule_type}|${t.interval_ms ?? 0}|${t.mode}|${t.prompt}|${t.precheck ?? ""}|${t.watch ? 1 : 0}|${t.watch_alert_id ?? ""}|${t.last_precheck_skip_at ?? 0}|${t.last_precheck_skip_reason ?? ""}|${t.last_run_source ?? ""}|${t.requested_run_source ?? ""}|${t.requested_run_focus ?? ""}|${t.agent_type ?? ""}|${t.cc_account ?? ""}|${t.claude_profile ?? ""}|${t.codex_profile ?? ""}|${t.opencode_profile ?? ""}|${t.pinned ? 1 : 0}|${t.agent_definition ?? ""}|${t.project_path ?? ""}`;
const newestFirst = (a: any, b: any) => (b.created_at ?? 0) - (a.created_at ?? 0);

// Which conversations the viewer sees carry an armed trigger their own roster
// cannot explain — the ONLY session field this reads, so heartbeat churn on the
// rest of the row never re-runs the candidate scan.
const armedStampSig = makeCollectionSig<any>((s) => `${s?._id ?? ""}:${s?.armed_trigger_kind ?? ""}`);

// The roster wants only armed triggers, which is all the query sends; this
// filter is belt-and-braces against a server that still sends the rest.
const keepArmed = (rows: any[]) => (rows ?? []).filter((t) => ARMED_STATUSES.has(t.status));

/** Feeder: the anchored foreign triggers (see components/triggerTasks.ts,
 *  foreignTriggerConvIds). Skips entirely when the roster explains every
 *  armed stamp — the common case, and then this costs no subscription. */
export function useSyncForeignTriggers(own: TaskRow[], enabled = true) {
  const stampSig = useInboxStore(useCallback((s: any) => armedStampSig(s.sessions), []));
  // A comma-joined key, not the array: the array IS the subscription args, so
  // a fresh-but-equal one would resubscribe on every render.
  const key = useMemo(
    () =>
      foreignTriggerConvIds(useInboxStore.getState().sessions as any, own)
        .filter(isConvexId)
        .join(","),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stampSig IS the armed-stamp digest of s.sessions; depending on the raw collection would re-run this on every heartbeat
    [stampSig, own],
  );
  const args = useMemo(
    () => (enabled && key ? { conversation_ids: key.split(",") } : ("skip" as const)),
    [enabled, key],
  );
  return useSyncCollection("foreignTriggers", api.agentTasks.webListForConversations, args, {
    select: keepArmed,
  });
}

/**
 * Reader: every trigger, newest first, from the store. `ready` is false only
 * until the first live answer; a populated cache is the ordinary first
 * paint, not a loading state.
 *
 * "Every" means own AND anchored foreign: a trigger armed by a remote daemon's
 * bot login on a conversation the viewer can see is the viewer's trigger to
 * read, even though webList (indexed by user_id) can never carry it.
 */
export function useTriggers(): { tasks: any[]; ready: boolean } {
  const { ready } = useSyncTriggers();
  const own = useCollectionRows<any>("agentTasks", { sig: triggerSig, sort: newestFirst });
  // Gated on the own roster having landed: before it does, every armed stamp
  // looks unexplained, and the feeder would ask for the whole set and then
  // immediately narrow.
  useSyncForeignTriggers(own, ready || own.length > 0);
  const foreign = useCollectionRows<any>("foreignTriggers", { sig: triggerSig, sort: newestFirst });
  const tasks = useMemo(() => mergeTriggerRosters(own, foreign, newestFirst), [own, foreign]);
  return { tasks, ready };
}

/**
 * Reader: every trigger armed on one standing session (org-staffing.md S25),
 * armed first, then by next run. The viewer's own roster cannot carry a
 * trigger armed under another account (the seat's host), so the per
 * conversation query fills in what the roster lacks, as the header strip
 * does. Empty without a conversation.
 */
export function useSeatTriggers(conversationId: string | null | undefined): TaskRow[] {
  const { tasks: own } = useTriggers();
  const { data: foreign } = useStoredQuery(api.agentTasks.webListForConversation, conversationId && isConvexId(conversationId) ? { conversation_id: conversationId } : "skip");
  return useMemo<TaskRow[]>(() => {
    if (!conversationId) return [];
    const seen = new Set<string>();
    const all: TaskRow[] = [];
    for (const t of [...(own as TaskRow[]), ...((foreign ?? []) as TaskRow[])]) {
      if (t.originating_conversation_id !== conversationId || seen.has(t._id)) continue;
      seen.add(t._id);
      all.push(t);
    }
    const armed = (t: TaskRow) => (ARMED_STATUSES.has(t.status) ? 0 : 1);
    all.sort((a, b) => armed(a) - armed(b) || (a.run_at ?? Infinity) - (b.run_at ?? Infinity));
    return all;
  }, [own, foreign, conversationId]);
}

/**
 * A trigger's run history. The server's `_id` is the run's conversation id
 * and repeats across inject-mode runs, so rows are keyed by run_key and
 * stamped with their task_id so the reader can select by task.
 */
export function useSyncTriggerRuns(taskId: string | null | undefined) {
  const select = useCallback(
    (rows: any[]) => keyRowsBy(rows, "run_key").map((r) => ({ ...r, task_id: taskId })),
    [taskId],
  );
  return useSyncCollection(
    "agentTaskRuns",
    api.agentTasks.webListRuns,
    taskId ? { task_id: taskId } : "skip",
    { select },
  );
}

const runSig = (r: any) => `${r.status}|${r.title}|${r.idle_summary ?? ""}|${r.kind}|${r.source ?? ""}|${r.precheck_command ?? ""}|${r.precheck_output ?? ""}`;

/** Reader: one trigger's runs, newest first, from the store. Pass null to
 *  skip (a collapsed row costs no query). Returns undefined only while the
 *  cache is empty AND the first answer is in flight. */
export function useTriggerRuns(taskId: string | null | undefined): any[] | undefined {
  const { ready } = useSyncTriggerRuns(taskId);
  const where = useMemo(() => (taskId ? (r: any) => r.task_id === taskId : () => false), [taskId]);
  const runs = useCollectionRows<any>("agentTaskRuns", { where, sig: runSig, sort: newestFirst });
  if (!taskId) return undefined;
  if (runs.length > 0) return runs;
  return ready ? runs : undefined;
}

/**
 * One-shot fetch of a trigger's runs for a click that needs the newest run
 * NOW (deep-linking to its trigger message). Serves the store's cached rows
 * when it has any; otherwise queries and lands the page in the store so the
 * next click (and the run rail) read it for free.
 */
export async function fetchTriggerRuns(convex: { query: (q: any, args: any) => Promise<any> }, taskId: string): Promise<any[]> {
  const cached = (Object.values(useInboxStore.getState().agentTaskRuns) as any[])
    .filter((r) => r?.task_id === taskId)
    .sort(newestFirst);
  if (cached.length > 0) return cached;
  const rows = await convex.query(api.agentTasks.webListRuns, { task_id: taskId });
  const keyed = keyRowsBy(rows as any[], "run_key").map((r) => ({ ...r, task_id: taskId }));
  useInboxStore.getState().syncTable("agentTaskRuns", keyed);
  return keyed.sort(newestFirst);
}
