import { createContext, useMemo } from "react";
import { useTrackedStore, sessionsWakeSig, filterInboxScope, resolveInboxViewMode } from "../store/inboxStore";
import { priorityOrderSig, priorityPlaceReader, sortQueueByPriority } from "../store/priorityOrder";
import { agentStatusAt } from "../lib/liveness";
import { makeCollectionSig } from "../store/wakeSig";
import { mapSlots } from "../store/simSlot";
import {
  decisionQueueItems,
  inViewerQueue,
  queuesDecision,
  queuesOwnAsk,
  sortQueue,
  type QueueItem,
} from "../lib/decisionQueue";
import { messageDecisionRefs } from "../lib/messageDecisionRefs";
import { SYNTHETIC_POLL_OPTION, type PollQuestion } from "../lib/pollPayload";
import { isPriorityCard } from "@codecast/shared/contracts/priorityCard";

// Structural signature for the decision collection: everything the queue
// branches on, nothing that churns. Rows only change on ask/answer, so this
// is cheap, but it keeps the queue from re-rendering on unrelated store work.
const decisionsWakeSig = makeCollectionSig<any>(
  (d) => `${d._id}:${d.status}:${d.blocking}:${d.stack_id ?? ""}:${d.created_at}:${d.updated_at ?? 0}:${d.options?.length ?? 0}`
);

// listMessages pages newest-first; every other caller works oldest-first.
// Normalize once here so "the last X" means the same thing in both worlds.
function chronological(messages: any[]): any[] {
  return [...messages].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
}

/** The last AskUserQuestion tool_use in a conversation that has no result yet. */
export function openQuestionFromMessages(raw: any[] | undefined): {
  question: PollQuestion;
  toolUseId: string;
  createdAt: number;
} | null {
  if (!raw?.length) return null;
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
): QueueItem[] {
  const mine = filterInboxScope(sessions, "mine", meId);
  const items = decisionQueueItems(decisions, sessions, (d) => queuesDecision(d, meId));

  // A session that has an authored decision open is already represented;
  // its AUQ row would be the same interruption counted twice.
  const authored = new Set(items.map((i) => i.conversationId));

  for (const row of Object.values(mine) as any[]) {
    if (authored.has(row._id)) continue;
    // questionResolutions: answered/dismissed HERE — same predicate the rail
    // section renders with, so the queue and the rail agree in every render.
    // A prompt its agent owner answers is the agent's, never the person's
    // queue, until the agent passes it up (shared agentAnswersRow).
    if (!queuesOwnAsk(row, resolutions)) {
      // No longer asking — forget the stamp so a future question is timed
      // from when it actually appeared, not from this tab's first boot.
      forgetBlocked(row._id);
      continue;
    }
    items.push({
      key: `ask:${row._id}`,
      source: row.awaiting_input ? "ask" : "permission",
      conversationId: row._id,
      session: row,
      // Filled in by the card once the conversation's messages load.
      question: row.title || "Waiting on you",
      options: [],
      blocking: true,
      createdAt: blockedSinceFor(row._id, row.updated_at),
    });
  }
  return sortQueue(items);
}

export function useDecisionQueue(): QueueItem[] {
  const s = useTrackedStore([
    (st: any) => decisionsWakeSig(st.sessionDecisions),
    (st: any) => sessionsWakeSig(st.sessions),
    (st: any) => st.questionResolutions,
    (st: any) => st.currentUser?._id,
    (st: any) => prioritiesSig(st),
  ]);
  const byRank = prioritiesSig(s);

  return useMemo(() => {
    const queue = buildDecisionQueue(s.sessionDecisions, s.sessions, s.questionResolutions, s.currentUser?._id);
    if (!byRank) return queue;
    // The inbox's Priorities view: the panel numbers and the stepper walks one order, by rank.
    const placeOf = priorityPlaceReader(s);
    return sortQueueByPriority(queue, (id) => placeOf(s.sessions[id] ?? {}));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- byRank is the signature of the priorities and links the sort reads
  }, [s.sessionDecisions, s.sessions, s.questionResolutions, s.currentUser?._id, byRank]);
}

/** While the inbox's Priorities view is up, a signature of what orders the queue by rank (store/priorityOrder priorityOrderSig); "" otherwise. */
function prioritiesSig(st: any): string {
  return resolveInboxViewMode(st) === "priorities" ? priorityOrderSig(st) : "";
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
// each is answered. Signature-gated: rows change only on ask/answer and the
// pinned state's wording. A priority card sitting in the session is not one of
// its asks (THE RULE on isPriorityCard): it lives in its person's queue.
export const sessionAsk = (d: { conversation_id?: string; priority_card?: unknown }, conversationId: string) => d.conversation_id === conversationId && !isPriorityCard(d);

/** The decision rows a session's page answers: the ones it asked itself
 *  (sessionAsk), and every open one its pinned state names by `sd-N`,
 *  whoever asked it. A lead pins "approve sd-6172 and sd-6169" while its
 *  workers asked both, and the person who opens the lead to approve must find
 *  them there (ct-108561). A named decision already answered or withdrawn
 *  adds nothing, and neither does a priority card. */
export function sessionAskRows(decisions: Record<string, any>, conversationId: string, threadState: string | null | undefined): any[] {
  const named = threadState ? new Set(messageDecisionRefs(threadState).map((r) => r.toLowerCase())) : null;
  const out: any[] = [];
  for (const d of Object.values(decisions) as any[]) {
    if (sessionAsk(d, conversationId)) out.push(d);
    else if (named?.size && d.status === "pending" && !isPriorityCard(d) && named.has(String(d.short_id ?? "").toLowerCase())) out.push(d);
  }
  return out;
}

/** The pinned state a page and its inbox row read, wherever the store holds the conversation. */
const pinnedStateOf = (st: any, conversationId: string): string | undefined =>
  st.sessions[conversationId]?.thread_state ?? st.conversations?.[conversationId]?.thread_state ?? undefined;

// The open decisions in the person's queue, indexed once per collection ref:
// every inbox card asks on each store change, so none scans the collection.
type OpenAskIndex = { own: Map<string, number>; byShortId: Map<string, any> };
const openAskIndexes = new WeakMap<object, OpenAskIndex>();
function openAskIndex(decisions: Record<string, any>): OpenAskIndex {
  let idx = openAskIndexes.get(decisions);
  if (!idx) {
    idx = { own: new Map(), byShortId: new Map() };
    for (const d of Object.values(decisions) as any[]) {
      if (d.status !== "pending" || !inViewerQueue(d) || isPriorityCard(d)) continue;
      idx.own.set(d.conversation_id, (idx.own.get(d.conversation_id) ?? 0) + 1);
      if (d.short_id) idx.byShortId.set(String(d.short_id).toLowerCase(), d);
    }
    openAskIndexes.set(decisions, idx);
  }
  return idx;
}

/** How many open decisions in the person's queue this session's page answers
 *  (sessionAskRows): its own, and the ones its pinned state names. The inbox
 *  row offers them in one press. */
export function openAskCount(st: any, conversationId: string): number {
  const idx = openAskIndex(st.sessionDecisions ?? {});
  let n = idx.own.get(conversationId) ?? 0;
  const state = pinnedStateOf(st, conversationId);
  if (state) {
    for (const ref of new Set(messageDecisionRefs(state).map((r) => r.toLowerCase()))) {
      const d = idx.byShortId.get(ref);
      if (d && d.conversation_id !== conversationId) n++;
    }
  }
  return n;
}

export function usePendingDecisionItems(conversationId: string | null | undefined): QueueItem[] {
  const s = useTrackedStore([
    (st: any) => {
      if (!conversationId) return "";
      let sig = "";
      for (const d of sessionAskRows(st.sessionDecisions, conversationId, pinnedStateOf(st, conversationId))) {
        if (d.status === "pending") sig += `${d._id}:${d.created_at}:${d.updated_at ?? 0}|`;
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
    for (const d of sessionAskRows(s.sessionDecisions, conversationId, pinnedStateOf(s, conversationId))) mine[d._id] = d;
    // A blocking ask parks the session, so it outranks an advisory one that
    // happened to be posted earlier; otherwise oldest first, as in the queue.
    return decisionQueueItems(mine, s.sessions).sort(
      (a, b) => Number(b.blocking) - Number(a.blocking) || a.createdAt - b.createdAt
    );
  }, [conversationId, s.sessionDecisions, s.sessions, s.conversations]);
}
