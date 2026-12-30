// Code changes as objects, chg-N (docs/architecture/changes.md CH13, CH16): the feeders of `codeChanges` (the record, one
// home whichever query sent it) and `codeChangeDetails` (what only codeChanges.get returns), and their readers. A server
// without these functions feeds nothing and every reader answers from what the store holds. The phone's bundle reaches
// this file: relative imports, nothing DOM-only.
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { useConvex } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import type { CodeChangeDetail, CodeChangeRow, CodeChangeStanding } from "@codecast/shared/contracts/codeChange";
import { isPrivateLink } from "@codecast/shared/contracts/codeChange";
import type { ChangeRunReader, Lifecycle } from "@codecast/shared/changeLifecycle";
import { isConvexId } from "@codecast/shared/entities";
import { codeChangeInStore, type CodeChangeState } from "../lib/changes/inStore";
import { changesGone, changesUnjudged, finishedGone, type ReadFinished } from "../lib/changes/listAnswer";
import { codeChangeReadLive, holdLiveCodeChange, onLiveCodeChanges } from "../lib/changes/liveReads";
import { codeChangeEndedAt, codeChangeLifecycle, codeChangeOpen, codeChangeReserved, splitCodeChange, withWritersAtWork, type CodeChangeDetailRow, type CodeChangeView, type SpokenRun } from "../lib/changes/record";
import { isDetailPinned, pinDetailRows } from "../lib/detailRows";
import { lookup } from "../lib/liveEntities";
import { sessionWorkspaceOf, type SessionRows } from "../lib/sessionFlowWorkspace";
import { activeWorkspaceKeyOf, type StrictWorkspaceKey } from "../lib/workspaceScope";
import { noteEvictedRows } from "../store/idbCollectionDiff";
import { sessionWorkState, useInboxStore, whenCacheHydrated } from "../store/inboxStore";
import { offerRefusalToHost } from "../store/syncReplication";
import { syncTransaction } from "../store/syncTransaction";
import { useCollectionRows } from "./useCollectionRows";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useServerAuthSettled } from "./useServerAuthSettled";
import { applyCollectionFeed, entityIdArgs, useFeederError, useSyncCollection } from "./useSyncCollection";
import { useIsSyncHost } from "./useSyncRole";
import { useWatchEffect } from "./useWatchEffect";
import { useWorkspaceCollection } from "./useWorkspaceCollection";

const api = _api as any;
const stateOf = () => useInboxStore.getState() as unknown as CodeChangeState & { dropRows: (key: string, ids: string[]) => void };

/** Drop rows this window may no longer show, from disk too. Never a tombstone: a change the reader may see again comes back with its next answer. */
function dropHeld(key: "codeChanges" | "codeChangeDetails", ids: string[]) {
  if (!ids.length) return;
  // The window that writes the key to disk: the host for the shared list, each window for its own details.
  const shared = key === "codeChanges" && useInboxStore.getState().syncRole === "follower";
  if (!shared) noteEvictedRows(key, ids);
  stateOf().dropRows(key, ids);
  // The host holds the shared copy, and its own list may say nothing of this change: it hears of the refusal here.
  if (shared) offerRefusalToHost("codeChanges", ids);
}

// ── The list ─────────────────────────────────────────────────────────────────

const FINISHED_PAGE = 50;

/** One list answer for a workspace, as its feeder lands it. */
export function applyCodeChanges(workspace: string, answer: CodeChangeRow[] | null | undefined): void {
  if (!answer) return;
  syncTransaction(() => {
    dropHeld("codeChanges", changesGone(stateOf().codeChanges, answer, workspace));
    applyCollectionFeed("codeChanges", answer);
  });
}

/** How long a re-check of a workspace's older ended changes stands. */
const RECHECK_MS = 6 * 60 * 60_000;
const rechecked = new Map<string, number>();
/** The answer each workspace's list gave last. */
const latest = new Map<string, ReadonlyArray<CodeChangeRow>>();
/** Test seam. */
export const resetCodeChangeRechecks = () => rechecked.clear();

/**
 * The held ended changes an answer cannot speak for are read for once: one may have left the reader's sight since this
 * window cached it, and the live list, which carries only what moved last, will never say so.
 */
export async function recheckFinished(workspace: string, answer: ReadonlyArray<CodeChangeRow>, read: ReadFinished, now = Date.now()): Promise<void> {
  latest.set(workspace, answer);
  await whenCacheHydrated();
  if (latest.get(workspace) !== answer) return;
  // The rows the disk brought after the answer landed are judged by it too.
  dropHeld("codeChanges", changesGone(stateOf().codeChanges, answer, workspace));
  if (now - (rechecked.get(workspace) ?? -Infinity) < RECHECK_MS) return;
  const asked = changesUnjudged(stateOf().codeChanges, answer, workspace);
  if (!asked.length) return;
  rechecked.set(workspace, now);
  const gone = await finishedGone(asked, read).catch(() => [] as string[]);
  const was = new Map(asked.map((c) => [c._id, c]));
  // One that moved while its pages were read, or that a reader has open by now, is somebody else's to answer for.
  dropHeld("codeChanges", gone.filter((id) => {
    const row = stateOf().codeChanges?.[id];
    return !!row && row.workspace === workspace && codeChangeEndedAt(row) === codeChangeEndedAt(was.get(id)!) && !isDetailPinned("codeChangeDetails", id);
  }));
}

/** Whether the store holds any change of a workspace. */
function holdsAny(s: CodeChangeState, workspace: string): boolean {
  for (const id in s.codeChanges) if (s.codeChanges?.[id]?.workspace === workspace) return true;
  return false;
}

/**
 * Feeder: a workspace's changes, every open one and the ones that moved last. HostFeeders mounts it for the active
 * workspace, and any other window gets those rows from the host; a page on another workspace feeds its own. A window that
 * holds none asks for itself: the host may have none either, may not have asked yet, or may have been refused, and only an
 * answer tells an empty workspace from one nobody could read.
 */
export function useSyncCodeChanges(workspace?: StrictWorkspaceKey | null): { ready: boolean; error: Error | null } {
  const host = useIsSyncHost();
  const authSettled = useServerAuthSettled();
  const active = useInboxStore(activeWorkspaceKeyOf);
  const key = workspace === undefined ? active : workspace;
  const follows = !host && key === active;
  const holds = useInboxStore((s) => follows && !!key && holdsAny(s as unknown as CodeChangeState, key));
  const feeds = !!key && authSettled && (!follows || !holds);
  const { data, error } = useQueryNoThrow(api.codeChanges.list, feeds ? { workspace: key } : "skip");
  useFeederError("codeChanges:list", error);
  const convex = useConvex();
  useConvexSync(data as CodeChangeRow[] | null | undefined, useCallback((answer: CodeChangeRow[] | null) => {
    if (!answer) return;
    const workspace = String(key);
    applyCodeChanges(workspace, answer);
    void recheckFinished(workspace, answer, (how, cursor) => convex.query(api.codeChanges.finished, { workspace, how, paginationOpts: { numItems: FINISHED_PAGE, cursor } }));
  }, [key, convex]));
  const ready = data !== undefined || !!error || holds;
  return useMemo(() => ({ ready, error: error ?? null }), [ready, error]);
}

/** Reader: a workspace's changes (the active one's by default), newest activity first; one repository's when it is named (`owner/name`). */
export function useCodeChanges(workspace?: StrictWorkspaceKey | null, repository?: string | null): CodeChangeRow[] {
  const rows = useWorkspaceCollection<CodeChangeRow>("codeChanges", undefined, workspace);
  const repo = repository?.toLowerCase();
  return useMemo(() => rows.filter((c) => !repo || c.repository === repo).sort((a, b) => b.updated_at - a.updated_at), [rows, repo]);
}

/**
 * Pages back through what shipped or closed, past what the list holds: each `more()` reads one page into the store, where
 * useCodeChanges finds it. `failed`: the last page did not come, and `more()` asks for it again.
 */
export function useMoreCodeChanges(how: "shipped" | "closed", workspace?: StrictWorkspaceKey | null, repository?: string | null): { more: () => Promise<void>; done: boolean; loading: boolean; failed: boolean } {
  const convex = useConvex();
  const active = useInboxStore(activeWorkspaceKeyOf);
  const key = workspace === undefined ? active : workspace;
  const scope = `${how}|${key ?? ""}|${repository ?? ""}`;
  const [at, setAt] = useState<{ scope: string; cursor: string | null; done: boolean; loading: boolean; failed: boolean }>({ scope, cursor: null, done: false, loading: false, failed: false });
  const now = at.scope === scope ? at : { scope, cursor: null, done: false, loading: false, failed: false };
  const more = useCallback(async () => {
    if (!key || now.done || now.loading) return;
    setAt({ ...now, loading: true, failed: false });
    // A page that comes back for a scope the reader has left still lands in the store; only the cursor is dropped.
    const settle = (next: Partial<typeof now>) => setAt((cur) => (cur.scope === scope ? { ...cur, loading: false, ...next } : cur));
    try {
      const page = await convex.query(api.codeChanges.finished, { workspace: key, how, ...(repository ? { repository } : {}), paginationOpts: { numItems: FINISHED_PAGE, cursor: now.cursor } });
      applyCollectionFeed("codeChanges", page.page);
      settle({ cursor: page.continueCursor, done: page.isDone });
    } catch {
      settle({ failed: true });
    }
  }, [convex, key, how, repository, scope, now.cursor, now.done, now.loading]); // eslint-disable-line react-hooks/exhaustive-deps -- `now` is read through its fields
  return { more, done: now.done, loading: now.loading, failed: now.failed };
}

// ── Where the listed ones stand ──────────────────────────────────────────────

/** One workspace's answer, whole. */
type StandingRow = { _id: string; changes: CodeChangeStanding[] };

/** Feeder: where a workspace's listed changes stand, in one read. The page that groups them mounts it. */
export function useSyncChangeStandings(workspace: StrictWorkspaceKey): { ready: boolean; failed: boolean } {
  const select = useCallback((changes: CodeChangeStanding[]): StandingRow[] => [{ _id: workspace, changes }], [workspace]);
  const { ready, error } = useSyncCollection("codeChangeStanding", api.codeChanges.standing, { workspace }, { select });
  return { ready, failed: !!error };
}

/** Reader: where each stands, by change id. `live`: this page's own read has answered; what an earlier page left says nothing of now. */
export function useChangeStandings(workspace: StrictWorkspaceKey | null, live: boolean): ReadonlyMap<string, CodeChangeStanding> | undefined {
  const row = useInboxStore((s) => (live && workspace ? (s as unknown as { codeChangeStanding?: Record<string, StandingRow> }).codeChangeStanding?.[workspace] : undefined));
  return useMemo(() => row && new Map(row.changes.map((c) => [c.change_id, c])), [row]);
}

// ── One change ───────────────────────────────────────────────────────────────

/** One `get` answer as its feeder lands it: the record to its one home, the rest beside it. */
export function applyCodeChange(answer: CodeChangeDetail | null | undefined): void {
  if (!answer) return;
  const { row, detail } = splitCodeChange(answer, stateOf().codeChangeDetails?.[answer._id], Date.now());
  syncTransaction(() => {
    applyCollectionFeed("codeChanges", [row]);
    applyCollectionFeed("codeChangeDetails", [detail]);
  });
}

/** A change the server will not show this reader leaves the window, so nothing it held paints again. */
export function dropCodeChangeCopies(ref: string): void {
  const s = stateOf();
  const id = (lookup(s.codeChanges, ref) ?? lookup(s.codeChangeDetails, ref))?._id as string | undefined;
  if (!id) return;
  dropHeld("codeChanges", [id]);
  dropHeld("codeChangeDetails", [id]);
}

/**
 * Feeder: one change by `chg-N` or id, every window's own. One subscription, which every surface that shows the change
 * shares. `refused`: there is no such change, or the reader may not see it. A row keyed by a client id (the render
 * gallery's) was never the server's, so a refusal leaves it.
 */
export function useSyncCodeChange(ref: string | null | undefined): { ready: boolean; refused: boolean; error: Error | null } {
  const key = ref ? ref.trim().toLowerCase() : null;
  const authSettled = useServerAuthSettled();
  const { data, error } = useQueryNoThrow(api.codeChanges.get, key && authSettled ? { ref: key } : "skip");
  useFeederError("codeChanges:get", error);
  useConvexSync(data as CodeChangeDetail | null | undefined, applyCodeChange);
  const localOnly = useInboxStore((s) => {
    const row = key && data === null ? lookup((s as unknown as CodeChangeState).codeChanges, key) : undefined;
    return !!row && !isConvexId(String(row._id));
  });
  const refused = data === null && !localOnly;
  const answered = (data as CodeChangeDetail | null | undefined)?._id;
  useWatchEffect(() => (answered ? holdLiveCodeChange(answered) : undefined), [answered]);
  useWatchEffect(() => {
    if (key && refused) dropCodeChangeCopies(key);
  }, [key, refused]);
  const ready = data !== undefined;
  return useMemo(() => ({ ready, refused, error: error ?? null }), [ready, refused, error]);
}

/** Which of these sessions of changes are at work right now, held still until any starts or stops. */
export function useWritersAtWork(writers: CodeChangeView["writers"]): ReadonlySet<string> {
  const sig = useInboxStore((s) => {
    if (!writers?.length) return "";
    return writers.flatMap((w) => {
      const row = isPrivateLink(w) ? undefined : s.sessions[w.conversation_id];
      return row && sessionWorkState(row) === "working" ? [row._id] : [];
    }).join();
  });
  return useMemo(() => new Set(sig ? sig.split(",") : []), [sig]);
}

/** Reader: a change as the store holds it, its detail held against the cap while mounted. */
export function useHeldCodeChange(ref: string | null | undefined): CodeChangeView | undefined {
  const view = useInboxStore((s) => (ref ? codeChangeInStore(s as unknown as CodeChangeState, ref) : undefined));
  const id = view?._id;
  useWatchEffect(() => (id ? pinDetailRows("codeChangeDetails", [id]) : undefined), [id]);
  const working = useWritersAtWork(view?.writers);
  return useMemo(() => view && withWritersAtWork(view, working), [view, working]);
}

/** A change and its feeder: what the store holds at once, kept live. `feed` false reads only what another surface fed. */
export function useCodeChange(ref: string | null | undefined, opts?: { feed?: boolean }): { change: CodeChangeView | undefined; ready: boolean; refused: boolean; error: Error | null } {
  const feed = useSyncCodeChange(opts?.feed === false ? null : ref);
  const held = useHeldCodeChange(ref);
  const change = feed.refused ? undefined : held;
  return useMemo(() => ({ change, ...feed }), [change, feed]);
}

/** Who is looking, as a change's run reads them. */
export function useChangeReader(): ChangeRunReader {
  const id = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const name = useInboxStore((s) => ((s.currentUser as { name?: string | null } | null)?.name ?? null));
  return useMemo(() => ({ id, name }), [id, name]);
}

/**
 * Where a change is, null until something held says. `spoken`: what a page that holds its run's graph says of the run
 * (lib/changes/runFacts runFactsOf), which replaces the plain row's reading of that same run.
 */
export function useCodeChangeLifecycle(ref: string | null | undefined, opts?: { feed?: boolean; spoken?: SpokenRun | null }): Lifecycle | null {
  const { change } = useCodeChange(ref, opts);
  const reader = useChangeReader();
  const spoken = opts?.spoken ?? null;
  return useMemo(() => codeChangeLifecycle(change, reader, { spoken }), [change, reader, spoken]);
}

// ── A task's and a session's ─────────────────────────────────────────────────

/** Of these changes, the ones whose own read this window keeps live, as one string that moves when any does. */
export function useLiveCodeChanges(ids: ReadonlyArray<string>): string {
  const now = useCallback(() => ids.filter(codeChangeReadLive).join(), [ids]);
  return useSyncExternalStore(onLiveCodeChanges, now, now);
}

const rowSig = (c: CodeChangeRow) => `${c.updated_at}`;
const newestFirst = (a: CodeChangeRow, b: CodeChangeRow) => b.created_at - a.created_at;
const NONE = () => false;

const TASK_REF = /^ct-\d+$/i;

/**
 * Feeder and reader: a task's changes, newest first, by the link each record holds, so a link or an unlink shows at once.
 * The task is named by its id or by `ct-N`; `id` is what a `ct-N` came to, from the task this window holds or, where it
 * holds none, from the changes that answered.
 */
export function useTaskCodeChanges(task: string | null | undefined): { changes: CodeChangeRow[]; ready: boolean; id: string | null; error: Error | null; /** What the server said, which the store holds a moment later. */ answer: CodeChangeRow[] | undefined } {
  const named = task && !isConvexId(task) && TASK_REF.test(task) ? task.toLowerCase() : null;
  const ref = named ?? (task && isConvexId(task) ? task : null);
  const feed = useSyncCollection("codeChanges", api.codeChanges.forTask, ref ? { task: ref } : "skip");
  const heldId = useInboxStore((s) => (named ? (lookup(s.tasks as Record<string, any>, named)?._id as string | undefined) : undefined));
  const id = named ? heldId ?? (feed.data as CodeChangeRow[] | undefined)?.find((c) => c.task_id)?.task_id ?? null : ref;
  const where = useMemo(() => (id ? (c: CodeChangeRow) => c.task_id === id && !codeChangeReserved(c) : NONE), [id]);
  const changes = useCollectionRows<CodeChangeRow>("codeChanges", { where, sig: rowSig, sort: newestFirst });
  return { changes, ready: feed.ready || !!feed.error, id, error: feed.ready ? null : feed.error ?? null, answer: feed.data as CodeChangeRow[] | undefined };
}

const wroteIn = (d: CodeChangeDetailRow, conversation: string) =>
  [d.writer, ...(d.writers ?? [])].some((w) => !!w && !isPrivateLink(w) && w.conversation_id === conversation);
const detailWriters = (d: CodeChangeDetailRow) => [d.writer, ...(d.writers ?? [])].map((w) => (w && !isPrivateLink(w) ? w.conversation_id : "")).join(",");

/**
 * Whether a session may have an open change, from what this window holds, so nothing asks or waits where there can be
 * none. The active workspace's open changes are all here (useSyncCodeChanges); of another one's, a window that holds any
 * change at all knows only that the server records them.
 */
export function useMayHaveChanges(conversationId: string | null): boolean {
  return useInboxStore((s) => {
    if (!conversationId) return false;
    const workspace = sessionWorkspaceOf(s as unknown as SessionRows, conversationId);
    const whole = !!workspace && workspace === activeWorkspaceKeyOf(s);
    const rows = (s as unknown as CodeChangeState).codeChanges ?? {};
    for (const id in rows) if (!whole || (rows[id]?.workspace === workspace && codeChangeOpen(rows[id]!))) return true;
    return false;
  });
}

/**
 * Feeder and reader: the changes a session ships or wrote part of, newest first. A list row does not name its writers, so
 * which ones they are is the answer's to say; until it lands, the changes whose own read names this session.
 */
export function useSessionCodeChanges(conversationId: string | null | undefined): { changes: CodeChangeRow[]; ready: boolean; /** The read did not come: `changes` is only what this window holds. */ failed: boolean; /** What the server said, which the store holds a moment later. */ answer: CodeChangeRow[] | undefined } {
  const id = conversationId ?? null;
  const feed = useSyncCollection("codeChanges", api.codeChanges.forConversation, entityIdArgs("conversation_id", id ?? undefined));
  const wrote = useCollectionRows<CodeChangeDetailRow>("codeChangeDetails", { where: useMemo(() => (id ? (d: CodeChangeDetailRow) => wroteIn(d, id) : NONE), [id]), sig: detailWriters });
  const answer = feed.data as CodeChangeRow[] | undefined;
  const ids = (answer ?? wrote).map((c) => c._id).sort().join(",");
  const where = useMemo(() => {
    const set = new Set(ids ? ids.split(",") : []);
    return (c: CodeChangeRow) => set.has(c._id);
  }, [ids]);
  const changes = useCollectionRows<CodeChangeRow>("codeChanges", { where, sig: rowSig, sort: newestFirst });
  return { changes, ready: feed.ready || !!feed.error, failed: !feed.ready && !!feed.error, answer };
}
