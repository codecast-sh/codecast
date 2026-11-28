// What every surface that draws a priority (the list, a reference's card, the
// priority page) reads beside its rows: the inbox's live verdict for each
// linked session, and the store's lookups for a milestone's branches, pull
// requests and deploys (lib/priorityList builds the models from them).
import { isPriorityCard } from "@codecast/shared/contracts/priorityCard";
import { useMemo, useRef, useState } from "react";
import type { PriorityHistory, PriorityRow } from "@codecast/shared/contracts/priorities";
import { alignCounts, buildModels, type MilestoneModel, type PriorityModel } from "../lib/priorityList";
import { milestoneLinksOf } from "../lib/priorities";
import type { TeamDeployRow } from "../lib/deploys/targets";
import { hostedStopsSig } from "../lib/hostedNotice";
import {
  pendingSendWakeSig, placementDecisionsSig, resolveShowOld, sessionStructuralSig, sessionsWakeSig, teamInboxIdsOf, useInboxStore, useTrackedStore,
  type InboxSession, type SessionDecisionItem,
} from "../store/inboxStore";
import { makeCollectionSig } from "../store/wakeSig";
import { inboxMarkOf, type DrawnMark, type MarkInbox } from "../store/inboxMark";
import { useWorkspacesCollection } from "./useWorkspaceCollection";
import { INBOX_CLOCK_MS, subscribeCoarseTick, useCoarseNow } from "./useCoarseNow";
import { useWatchEffect } from "./useWatchEffect";
import type { DeployInfo } from "../lib/priorityList";

/**
 * Whose inbox a milestone's marks follow: web's sidebar, or the phone's inbox
 * (store/inboxMark inboxMarkOf).
 */
export type LiveInbox = MarkInbox;

/**
 * Where `inbox` holds its rows in place: the sidebar's focused id
 * (hooks/useSidebarFocusId, read on web and handed in), else the store's
 * currentSessionId, the phone's.
 */
type Focus = string | null | undefined;
const focusOf = (s: { currentSessionId?: string | null }, focusedId: Focus) => (focusedId === undefined ? s.currentSessionId ?? null : focusedId);

/** What `inbox` draws for one session (usePriorityLiveStates), or undefined when that inbox does not draw it. */
export function liveMarkOf(s: Parameters<typeof inboxMarkOf>[0] & { currentSessionId?: string | null }, id: string, now: number, inbox: LiveInbox = "sidebar", focusedId?: Focus): DrawnMark | undefined {
  return inboxMarkOf(s, id, { inbox, now, focusedId: focusOf(s, focusedId) }) ?? undefined;
}

/** A row's liveness stamps: a heartbeat moves them and nothing a card draws. */
/**
 * What a linked row's card reads for its mark beyond the inbox's structural
 * signature (sessionStatusOf, subagentStatusOf, the asks rule): its turn
 * state, an ask or a prompt, a failure, the agent's status, a hosted stop.
 * Counts and stamps only as the bits a mark branches on, so a streamed
 * message or a heartbeat signs the same.
 */
const markFactsOf = (r: InboxSession): string => [
  sessionStructuralSig(r), r.thread_state_status ?? "", r.awaiting_input ? 1 : 0,
  r.pending_api_error ? 1 : 0, r.pending_api_error_kind ?? "", r.session_error ? 1 : 0, r.agent_status ?? "", r.status ?? "",
  r.hosted_stop ?? "", (r.message_count ?? 0) > 0 ? 1 : 0, r.is_connected ? 1 : 0, r.tool_call_open_at ? 1 : 0, r.agent_type ?? "",
].join(":");
const markFactsByRow = new WeakMap<object, number>();
/** FNV-1a over a row's mark facts, kept per row object: a row the store did not touch is not signed again. */
function markFactsHash(r: InboxSession): number {
  let h = markFactsByRow.get(r);
  if (h === undefined) {
    h = 0x811c9dc5;
    for (const ch of markFactsOf(r)) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193);
    markFactsByRow.set(r, h);
  }
  return h;
}
/** What the Decisions queue (the sidebar's section, the phone's screen) reads off a decision (lib/decisionQueue queuesDecision): who it is asked of, and whether it stands. */
// A priority card is its person's, never its session's ask (isPriorityCard), so it wakes no milestone.
const queuedDecisionsSig = makeCollectionSig((d: SessionDecisionItem) => isPriorityCard(d) ? "" :
  `${d.conversation_id}|${d.status}|${d.blocking ? 1 : 0}|${d.stack_id ?? ""}|${d.in_queue === false ? 0 : 1}|${(d.asked_user_ids ?? []).join(",")}`);

/** The rows that stand as roles' leads, by role, per structural state of the sessions (a lead is a structural fact). */
let leadsMemo: { sig: string; leads: Map<string, string> } | null = null;
function roleLeadsOf(sessions: Record<string, InboxSession>): Map<string, string> {
  const sig = sessionsWakeSig(sessions);
  if (leadsMemo?.sig !== sig) {
    const leads = new Map<string, string>();
    for (const id in sessions) if (sessions[id]?.standing_role_id) leads.set(String(sessions[id].standing_role_id), id);
    leadsMemo = { sig, leads };
  }
  return leadsMemo.leads;
}
/**
 * A digest of the linked rows' mark facts and, for a role's session, its
 * lead's: what the marks read beyond the inbox's own wake signatures. Short
 * and numeric, never the rows spelled out.
 */
function linkedRowsSig(sessions: Record<string, InboxSession>, ids: readonly string[]): string {
  let leads: Map<string, string> | null = null;
  const out: number[] = [];
  for (const id of ids) {
    const r = sessions[id];
    if (!r) { out.push(0); continue; }
    out.push(markFactsHash(r));
    if (r.org_role_id) {
      leads ??= roleLeadsOf(sessions);
      const lead = sessions[leads.get(String(r.org_role_id)) ?? ""];
      if (lead) out.push(markFactsHash(lead));
    }
  }
  return out.map((h) => (h >>> 0).toString(36)).join(".");
}

/**
 * What each linked session's inbox draws for it, by conversation id
 * (lib/priorityList buildModels reads it and states the whole rule). The
 * inbox is placed again only when what placement reads moves: the inbox's
 * own wake signatures (structural session change, pending sends, decisions,
 * the view keys), a linked row's own facts and the focus. Its time-driven
 * flips ride the inbox clock: each tick places again and re-renders only when
 * a mark would change. A heartbeat that changes none of them places nothing
 * and wakes nothing, and neither does a tick.
 */
export function usePriorityLiveStates(ids: readonly string[], now: number, inbox: LiveInbox = "sidebar", focusedId?: Focus): (conversationId: string) => DrawnMark | undefined {
  const s = useTrackedStore([
    (st) => sessionsWakeSig(st.sessions),
    (st) => st.sessionsWithQueuedMessages,
    (st) => st.blockedReviveRequestedAt,
    (st) => pendingSendWakeSig(st.pendingMessages),
    (st) => st.pendingSessionCreates,
    (st) => st.currentUser?._id,
    (st) => st.clientState.ui?.inbox_scope,
    (st) => resolveShowOld(st.clientState.ui),
    (st) => teamInboxIdsOf(st),
    (st) => placementDecisionsSig(st.sessionDecisions),
    (st) => queuedDecisionsSig(st.sessionDecisions),
    (st) => st.questionResolutions,
    (st) => st.newSessionHolds,
    (st) => st.killedShelf?.ids,
    (st) => st.livenessHeldAt,
    (st) => hostedStopsSig(st.sessions, st.messages),
    (st) => st.currentSessionId,
    // Each linked row's own facts its card reads (an ask, an error, a stop), and its role lead's: a digest.
    (st) => linkedRowsSig(st.sessions, ids),
  ]);
  const key = ids.join(",");
  const rowsSig = linkedRowsSig(s.sessions, ids);
  const focus = focusOf(s, focusedId);
  // Bumped by an inbox tick that moved a mark: a tick re-renders only when placing again would draw something new.
  const [ticked, setTicked] = useState(0);
  const marksAt = (at: number, state: typeof s = s) => {
    const marks = new Map<string, DrawnMark>();
    for (const id of key ? key.split(",") : []) {
      const m = liveMarkOf(state as any, id, at, inbox, focus);
      if (m) marks.set(id, m);
    }
    return marks;
  };
  // Placed at the present whatever woke it (a tick or a store change); the last tick can be hours old.
  const marks = useMemo(() => marksAt(Math.max(now, Date.now())),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the wake signatures stand in for the churny refs placement reads
    [key, rowsSig, inbox, focus, now, ticked, sessionsWakeSig(s.sessions), s.sessionsWithQueuedMessages, s.blockedReviveRequestedAt, pendingSendWakeSig(s.pendingMessages), s.pendingSessionCreates, s.currentUser?._id, s.clientState.ui?.inbox_scope, resolveShowOld(s.clientState.ui), teamInboxIdsOf(s), placementDecisionsSig(s.sessionDecisions), queuedDecisionsSig(s.sessionDecisions), s.questionResolutions, s.newSessionHolds, s.killedShelf?.ids, s.livenessHeldAt, hostedStopsSig(s.sessions, s.messages)]);
  // On each tick, place again at the tick's instant over the store as it is now, and compare with what is drawn.
  const drawn = useMemo(() => marksSig(marks), [marks]);
  const latest = useRef({ marksAt, drawn });
  latest.current = { marksAt, drawn };
  useWatchEffect(() => subscribeCoarseTick(INBOX_CLOCK_MS, () => {
    const t = Date.now();
    if (marksSig(latest.current.marksAt(t, useInboxStore.getState() as typeof s)) !== latest.current.drawn) setTicked((n) => n + 1);
  }), []);
  return useMemo(() => (id: string) => marks.get(id), [marks]);
}

const marksSig = (marks: Map<string, DrawnMark>) => [...marks].map(([id, m]) => `${id}:${m.mark}:${m.asks ? 1 : 0}:${m.target}`).join(",");

/** Every linked session's conversation id across `rows`, sorted, once each. */
export function linkedSessionIds(rows: ReadonlyArray<Pick<PriorityRow, "links" | "mapped_links">>): string[] {
  return [...new Set(rows.flatMap((r) => milestoneLinksOf(r).flatMap((l) => l.sessions.map((s) => s.conversation_id))))].sort();
}

const prIndexes = new WeakMap<object, Map<string, string>>();
/** A pull request's state by "owner/repo#N", from the rows the store holds. */
function prStateIn(coll: Record<string, any> | undefined, ref: string): string | undefined {
  if (!coll) return undefined;
  let idx = prIndexes.get(coll);
  if (!idx) {
    idx = new Map();
    for (const pr of Object.values(coll)) idx.set(`${String(pr.repository).toLowerCase()}#${pr.number}`, pr.state ?? "open");
    prIndexes.set(coll, idx);
  }
  return idx.get(ref.toLowerCase());
}

/**
 * The newest deploy per target that shipped one of a milestone's tasks or
 * carried one of its sessions' commits. A milestone's deploys come only from
 * its priority's own workspace (`workspace`): where the store holds none of
 * that workspace's deploys there are none, never another workspace's.
 */
function deploysFor(m: MilestoneModel, workspace: string, deploys: readonly TeamDeployRow[]): DeployInfo[] {
  const tasks = new Set(m.tasks);
  const sessions = new Set(m.sessions.map((s) => s.conversation_id));
  const out: DeployInfo[] = [];
  const hits = deploys
    .filter((d) => d.workspace === workspace)
    .filter((d) => (d.tasks ?? []).some((t) => t.short_id && tasks.has(t.short_id)) || d.sessions.some((x) => sessions.has(x.conversation_id)))
    .map((d) => ({ id: d._id, short_id: d.short_id, target: d.target, status: d.status, at: d.live_at ?? d.finished_at ?? d.created_at }))
    .sort((a, b) => b.at - a.at);
  for (const d of hits) if (!out.some((x) => x.target === d.target)) out.push(d);
  return out;
}

/** What a milestone's links need from the store around the row: branches by session, a PR's state, deploys. */
export type LinkLookups = {
  branchOf: (conversationId: string) => string | null;
  prState: (ref: string) => string | undefined;
  /** `workspace`: the milestone's priority's own (PriorityRow.workspace). */
  deploysOf: (m: MilestoneModel, workspace: string) => DeployInfo[];
};

const DEFAULT_BRANCHES = new Set(["main", "master", "HEAD", "develop"]);

/** A milestone's branches: its sessions' worktree or git branch, never a default one. */
export const branchesOf = (m: MilestoneModel, lookups: LinkLookups) =>
  [...new Set(m.sessions.map((s) => lookups.branchOf(s.conversation_id)).filter((b): b is string => !!b && !DEFAULT_BRANCHES.has(b)))];

const NO_DAYS: string[] = [];

/** One priority's model (lib/priorityList buildModels), with `inbox`'s live verdict laid over its sessions. */
export function usePriorityModel(row: PriorityRow, history?: PriorityHistory, days: string[] = NO_DAYS, inbox: LiveInbox = "sidebar", focusedId?: string | null): PriorityModel {
  const now = useCoarseNow(30_000);
  const ids = useMemo(() => linkedSessionIds([row]), [row]);
  const live = usePriorityLiveStates(ids, now, inbox, focusedId);
  return useMemo(() => buildModels([row], history, live, days)[0], [row, history, live, days]);
}

/** What a row's model reads from `live`: each linked session's drawn mark, whether it asks, and where it opens. */
function rowMarksSig(row: PriorityRow, live: (conversationId: string) => DrawnMark | undefined): string {
  let out = "";
  for (const l of milestoneLinksOf(row)) for (const s of l.sessions) {
    const d = live(s.conversation_id);
    out += d ? `${d.mark}.${d.asks ? 1 : 0}.${d.target};` : "-;";
  }
  return out;
}

type KeptModel = { row: PriorityRow; marks: string; counts: string; model: PriorityModel };

/**
 * Every row's model (lib/priorityList buildModels), each the same object
 * while its row object, its linked sessions' drawn marks and its typing lane
 * on `days` are unchanged. A clock tick, a history answer or a live verdict
 * that moves one session rebuilds only the rows it touches, so a memoized
 * row (components/priorities/PriorityBlock) keeps its props.
 */
export function useRowModels(rows: readonly PriorityRow[], history: PriorityHistory | undefined, live: (conversationId: string) => DrawnMark | undefined, days: readonly string[]): PriorityModel[] {
  const kept = useRef(new Map<string, KeptModel>());
  return useMemo(() => {
    const lanes = new Map((history?.lanes ?? []).map((l) => [l.short_id ?? l.key, l]));
    const next = new Map<string, KeptModel>();
    const models = rows.map((row) => {
      const marks = rowMarksSig(row, live);
      const counts = alignCounts(history, days, lanes.get(row.short_id)?.counts).join(",");
      const was = kept.current.get(row.short_id);
      const keep = was && was.row === row && was.marks === marks && was.counts === counts ? was : { row, marks, counts, model: buildModels([row], history, live, days)[0] };
      next.set(row.short_id, keep);
      return keep.model;
    });
    kept.current = next;
    return models;
  }, [rows, history, live, days]);
}

/** Every pull request (`owner/repo#N`) the milestones of `rows` name, sorted, once each. */
export function linkedPrRefs(rows: ReadonlyArray<{ steps: ReadonlyArray<{ refs: ReadonlyArray<{ kind: string; id: string }> }> }>): string[] {
  return [...new Set(rows.flatMap((r) => r.steps.flatMap((st) => st.refs.filter((x) => x.kind === "pr").map((x) => x.id))))].sort();
}

/**
 * The lookups for the linked sessions (`sessionIds`), pull requests
 * (`prRefs`) and the workspaces (`workspaces`: the drawn priorities' own) a
 * surface draws. One subscription to a signature of just their branches and
 * states, so a branch or a PR's state changing repaints its chip, and nothing
 * else in those collections wakes it.
 */
export function usePriorityLookups(sessionIds: readonly string[], prRefs: readonly string[], workspaces: readonly string[]): LinkLookups {
  const deploys = useWorkspacesCollection<TeamDeployRow>("teamDeploys", (d) => `${d.status}:${d.live_at ?? ""}:${d.sessions.length}:${d.tasks?.length ?? 0}`, workspaces);
  const ids = sessionIds.join(",");
  const prs = prRefs.join(",");
  const sig = useInboxStore((s) => {
    const sessions = s.sessions as Record<string, any>;
    const branches = ids ? ids.split(",").map((id) => sessions[id]?.worktree_branch || sessions[id]?.git_branch || "").join(",") : "";
    const states = prs ? prs.split(",").map((ref) => prStateIn(s.pullRequests as Record<string, any>, ref) ?? "").join(",") : "";
    return `${branches}|${states}`;
  });
  return useMemo<LinkLookups>(() => ({
    branchOf: (id) => {
      const row = (useInboxStore.getState().sessions as Record<string, any>)[id];
      return row?.worktree_branch || row?.git_branch || null;
    },
    prState: (ref) => prStateIn(useInboxStore.getState().pullRequests as Record<string, any>, ref),
    deploysOf: (m, workspace) => deploysFor(m, workspace, deploys),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the signature is what the getState() reads above wake on
  }), [deploys, sig]);
}
