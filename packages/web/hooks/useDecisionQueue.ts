import { createContext, useMemo } from "react";
import { untilSig } from "@codecast/shared/contracts/decisionUntil";
import { useTrackedStore, sessionsWakeSig, filterInboxScope, resolveInboxArrange, pendingSendIdsOf, type SessionDecisionItem } from "../store/inboxStore";
import { arrangeRows, type InboxArrange } from "../store/inboxArrange";
import { priorityOrderSig, priorityPlaceReader, sortQueueByPriority } from "../store/priorityOrder";
import { agentStatusAt } from "../lib/liveness";
import { makeCollectionSig } from "../store/wakeSig";
import { mapSlots } from "../store/simSlot";
import {
  decisionQueueItems,
  queuesDecision,
  queuesOwnAsk,
  sortQueue,
  type QueueItem,
} from "../lib/decisionQueue";
import { SYNTHETIC_POLL_OPTION, type PollQuestion } from "../lib/pollPayload";
import { conversationRows } from "../lib/conversationRows";
import { isPriorityCard } from "@codecast/shared/contracts/priorityCard";

// Structural signature for the decision collection: everything the queue
// branches on, nothing that churns. Rows only change on ask/answer, so this
// is cheap, but it keeps the queue from re-rendering on unrelated store work.
const decisionsWakeSig = makeCollectionSig<any>(
  (d) => `${d._id}:${d.status}:${d.blocking}:${d.stack_id ?? ""}:${d.created_at}:${d.updated_at ?? 0}:${d.options?.length ?? 0}:${untilSig(d.until)}`
);

// listMessages pages newest-first; every other caller works oldest-first.
// Normalize once here so "the last X" means the same thing in both worlds.
const chronologicalCache = new WeakMap<any[], any[]>();
function chronological(messages: any[]): any[] {
  let ordered = chronologicalCache.get(messages);
  if (!ordered) {
    ordered = [...messages].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
    chronologicalCache.set(messages, ordered);
  }
  return ordered;
}

/** The last AskUserQuestion tool_use in a conversation that has no result yet. */
export function openQuestionFromMessages(raw: any[] | undefined): {
  question: PollQuestion;
  toolUseId: string;
  createdAt: number;
} | null {
  if (!raw?.length || !raw.some((m) => m.tool_calls?.some((tc: any) => tc.name === "AskUserQuestion"))) return null;
  const messages = chronological(raw);
  const resultIds = new Set<string>();
  for (const m of messages) {
    for (const r of m.tool_results ?? []) if (r.tool_use_id) resultIds.add(r.tool_use_id);
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    for (const tc of m.tool_calls ?? []) {
      if (tc.name !== "AskUserQuestion") continue;
      if (resultIds.has(tc.id)) continue;
      let parsed: any = {};
      try { parsed = JSON.parse(tc.input); } catch { continue; }
      const q = parsed?.questions?.[0];
      if (!q?.question || !Array.isArray(q.options)) continue;
      return { question: q as PollQuestion, toolUseId: tc.id, createdAt: m.timestamp ?? 0 };
    }
  }
  return null;
}

/** The most recent assistant prose — context for a poll with no authored payload. */
export function lastAssistantText(raw: any[] | undefined): string | undefined {
  if (!raw?.length) return undefined;
  const messages = chronological(raw);
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant") continue;
    const text = (m.content ?? "").trim();
    if (text) return text;
  }
  return undefined;
}

/**
 * The unified queue: authored `cast decide` rows plus sessions parked on a
 * Claude Code poll or permission prompt. Ordering comes from sortQueue —
 * see lib/decisionQueue.ts for the ranking rule and why it is this one.
 *
 * Poll cards carry no options here: the question payload lives in the
 * conversation's messages, which the queue view loads only for the card it is
 * showing (one at a time, so one extra subscription, not N).
 */
// "Blocked since" for a poll-sourced card.
//
// The obvious field, `updated_at`, is WRONG here: liveness heartbeats move it,
// so a card's age — and therefore its rank — would drift on every tick, and
// the queue would quietly reshuffle under the reader. That defeats the whole
// reason the ranking sorts by age (see lib/decisionQueue).
//
// The honest value is the server's `agent_status_updated_at` (when the session
// entered permission_blocked), but listInboxSessions does not carry it to the
// web today. Until it does, we stamp the first moment THIS client saw the
// session blocked. That is monotone and never churns; it resets on reload,
// which reorders equal-tier cards once rather than continuously.
const blockedSince = new Map<string, number>();

function blockedSinceFor(conversationId: string, updatedAt: number | undefined): number {
  const seen = blockedSince.get(conversationId);
  if (seen !== undefined) return seen;
  // First sighting: trust the row's own timestamp if it is in the past, so a
  // session already blocked before this tab opened does not sort as brand new.
  const stamp = Math.min(updatedAt ?? Date.now(), Date.now());
  blockedSince.set(conversationId, stamp);
  return stamp;
}

/** The sim's seam: each window stamps its own first sightings. */
export function __decisionQueueSimSlots() {
  return mapSlots({ blockedSince });
}

/** Drop the stamp when a session stops asking, so a later ask is timed fresh. */
function forgetBlocked(conversationId: string): void {
  blockedSince.delete(conversationId);
}

/** The queue from store state, pure: authored rows first, then sessions
 *  parked on a terminal question or permission prompt that no authored row
 *  covers (sessionHasOpenQuestion, which leaves hosted conversations to
 *  their decision rows). */
export function buildDecisionQueue(
  decisions: Record<string, any>,
  sessions: Record<string, any>,
  resolutions: Record<string, { at: number; message_count: number }> | undefined,
  meId: string | undefined,
  inFlight?: ReadonlySet<string>,
): QueueItem[] {
  const mine = filterInboxScope(sessions, "mine", meId);
  const items = decisionQueueItems(decisions, sessions, (d) => queuesDecision(d, meId));

  // A session that has an authored decision open is already represented;
  // its AUQ row would be the same interruption counted twice.
  const authored = new Set(items.map((i) => i.conversationId));

  for (const row of Object.values(mine) as any[]) {
    if (authored.has(row._id)) continue;
    const ask = ownAskItem(row, resolutions, inFlight);
    if (ask) items.push(ask);
  }
  return sortQueue(items);
}

/** A session's own open question or permission prompt as a queue item, or null when it is not asking.
 *  questionResolutions: answered/dismissed HERE — same predicate the rail
 *  section renders with, so the queue and the rail agree in every render.
 *  A prompt its agent owner answers is the agent's, never the person's
 *  queue, until the agent passes it up (shared agentAnswersRow). */
export function ownAskItem(row: any, resolutions: Record<string, { at: number; message_count: number }> | undefined, inFlight?: ReadonlySet<string>): QueueItem | null {
  if (!queuesOwnAsk(row, resolutions, inFlight)) {
    // No longer asking — forget the stamp so a future question is timed
    // from when it actually appeared, not from this tab's first boot.
    forgetBlocked(row._id);
    return null;
  }
  return {
    key: `ask:${row._id}`,
    source: row.awaiting_input ? "ask" : "permission",
    conversationId: row._id,
    session: row,
    // Filled in by the card once the conversation's messages load.
    question: row.title || "Waiting on you",
    options: [],
    blocking: true,
    createdAt: blockedSinceFor(row._id, row.updated_at),
  };
}

export function useDecisionQueue(): QueueItem[] {
  const s = useTrackedStore([
    (st: any) => decisionsWakeSig(st.sessionDecisions),
    (st: any) => sessionsWakeSig(st.sessions),
    (st: any) => st.questionResolutions,
    (st: any) => st.currentUser?._id,
    (st: any) => arrangeSig(st),
    (st: any) => inFlightSig(st),
  ]);
  const arranged = arrangeSig(s);
  const inFlight = inFlightSig(s);

  return useMemo(() => {
    const queue = buildDecisionQueue(s.sessionDecisions, s.sessions, s.questionResolutions, s.currentUser?._id, new Set(inFlight ? inFlight.split(",") : []));
    if (!arranged) return queue;
    // Grouped by Status, Decisions is a status section: the panel numbers and the
    // stepper walks one order, the chosen sort (as the keyboard walk sorts it).
    const arrange = resolveInboxArrange(s);
    if (arrange.sort === "priority") {
      const placeOf = priorityPlaceReader(s);
      return sortQueueByPriority(queue, (id) => placeOf(s.sessions[id] ?? {}));
    }
    return arrangeQueue(queue, arrange, (id) => s.sessions[id]);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- arranged is the signature of what the sort reads
  }, [s.sessionDecisions, s.sessions, s.questionResolutions, s.currentUser?._id, arranged, inFlight]);
}

/** The sessions with a send of the person's on its way (pendingSendIdsOf), as a short signature. */
const inFlightSig = (st: any): string => [...pendingSendIdsOf(st, Date.now())].sort().join(",");

/** While the inbox is grouped by Status with a sort other than its queue's own
 *  (Recent, newest first), a signature of what orders it; "" otherwise. */
function arrangeSig(st: any): string {
  const { group, sort, oldestFirst } = resolveInboxArrange(st);
  if (group !== "status" || (sort === "recent" && !oldestFirst)) return "";
  return sort === "priority" ? `priority|${priorityOrderSig(st)}` : `${sort}|${oldestFirst}`;
}

/** The queue by conversation in a time sort (arrangeRows), each conversation's asks kept in their order. */
function arrangeQueue(queue: QueueItem[], arrange: Pick<InboxArrange, "sort" | "oldestFirst">, sessionOf: (id: string) => { started_at?: number; updated_at?: number } | undefined): QueueItem[] {
  const byConv = new Map<string, QueueItem[]>();
  for (const item of queue) {
    const list = byConv.get(item.conversationId);
    if (list) list.push(item);
    else byConv.set(item.conversationId, [item]);
  }
  const convs = [...byConv.keys()].map((id) => ({ _id: id, started_at: sessionOf(id)?.started_at, updated_at: sessionOf(id)?.updated_at }));
  return arrangeRows(convs, arrange).flatMap((c) => byConv.get(c._id)!);
}

/** Options minus Claude Code's synthetic affordance rows, keeping true indices. */
export function visibleOptions(q: PollQuestion): Array<{ label: string; description?: string; index: number }> {
  return q.options
    .map((o, index) => ({ label: o.label, description: o.description, index }))
    .filter((o) => !SYNTHETIC_POLL_OPTION.test(o.label.trim()));
}

// The queue (/questions) renders the real conversation pane and only adds a
// stepper through this context: position, advance, skip, leave. Lives here —
// not in SessionDecisionCard — so the component module exports only
// components (Fast Refresh boundary).
export type DecisionStepper = {
  position: number;
  total: number;
  onDone: () => void;
  onSkip: () => void;
  // Back to the decision before this one; absent where there is no queue to walk.
  onPrev?: () => void;
  onExit?: () => void;
  // The item the queue is on. The thread's card shows it when it is one of the
  // thread's asks, and a poll / permission prompt, which has no authored row
  // in the store, gets its model this way.
  item?: QueueItem;
};

export const DecisionStepperContext = createContext<DecisionStepper | null>(null);

// A conversation's pending `cast decide` rows as queue items, in the order
// they are answered: the first is the one its card shows, the rest follow as
// each is answered. Signature-gated: rows change only on ask/answer. A
// priority card sitting in the session is not one of its asks (THE RULE on
// isPriorityCard): it lives in its person's queue.
export const sessionAsk = (d: { conversation_id?: string; priority_card?: unknown }, conversationId: string) => d.conversation_id === conversationId && !isPriorityCard(d);
const asksByRows = new WeakMap<readonly SessionDecisionItem[], readonly SessionDecisionItem[]>();
export function sessionAskRows(decisions: Record<string, SessionDecisionItem>, conversationId: string): readonly SessionDecisionItem[] {
  const rows = conversationRows(decisions, conversationId);
  let asks = asksByRows.get(rows);
  if (!asks) { asks = rows.filter(d => !isPriorityCard(d)); asksByRows.set(rows, asks); }
  return asks;
}
export function usePendingDecisionItems(conversationId: string | null | undefined): QueueItem[] {
  const s = useTrackedStore([
    (st: any) => {
      if (!conversationId) return "";
      let sig = "";
      for (const d of sessionAskRows(st.sessionDecisions, conversationId)) {
        if (d.status === "pending") sig += `${d._id}:${d.created_at}:${d.updated_at ?? 0}:${untilSig(d.until)}|`;
      }
      return sig;
    },
    (st: any) => {
      const row = conversationId ? st.sessions[conversationId] : undefined;
      return row ? `${row.title}|${row.project_path}|${row.is_idle}|${agentStatusAt(row, Date.now())}|${row.is_unresponsive}|${row.inbox_killed_at}` : "";
    },
  ]);
  return useMemo(() => {
    if (!conversationId) return [];
    const mine: Record<string, any> = {};
    for (const d of sessionAskRows(s.sessionDecisions, conversationId)) {
      mine[d._id] = d;
    }
    // A blocking ask parks the session, so it outranks an advisory one that
    // happened to be posted earlier; otherwise oldest first, as in the queue.
    return decisionQueueItems(mine, s.sessions).sort(
      (a, b) => Number(b.blocking) - Number(a.blocking) || a.createdAt - b.createdAt
    );
  }, [conversationId, s.sessionDecisions, s.sessions]);
}
