// The one rule for every Kill surface (the card menu, a selection, the
// palette, the phone): a kill ends at once unless it would cut off something
// in flight (shared closeInFlightReason: a turn, a question waiting on you,
// background work, a /loop, a workflow run, a queued start, a limit pick-up),
// cancel an armed trigger or drop queued messages; then it shows this review
// first.
import { nestParentIdOf } from "@codecast/convex/convex/ccAccountsShared";
import { closeInFlightReason, type InFlightReason, type StopLoss } from "@codecast/shared/contracts";
import type { InboxSession } from "../../store/inboxStore";
import { answerHeldSince, convHasPendingSend } from "../../store/inboxOverlays";
import { inFlightFactsOfRow, type CloseRow } from "../../lib/sessionClose";
import { armedInjectTasksFor, taskDisplayTitle, type TaskRow } from "../triggerTasks";
import type { SwitchLedger } from "./ConsequentialSwitch";
import { killSessionsLedger } from "./ledgers";

const titleOf = (s: InboxSession) => (s as { title?: string }).title || "Untitled session";

/** What a kill cuts off, by the reason the session is in flight. An unsent
 *  message is the Unsent row's, not a cut-off. */
const CUT_OFF: Record<InFlightReason, string | null> = {
  live: "Unfinished turns",
  awaiting: "Questions waiting on you",
  workflow: "Workflow runs",
  background: "Background work",
  fleet: "Workers waiting to start",
  loop: "Running /loops",
  limit: "Pick-ups after a limit",
  queued: null,
};

/** What a kill of this session cuts off, or null. The inbox row's is_idle
 *  false is a live turn too. */
function cutOffOf(s: InboxSession, now: number): string | null {
  const facts = inFlightFactsOfRow(s as CloseRow, now);
  const reason = closeInFlightReason({ ...facts, turnLive: facts.turnLive || s.is_idle === false });
  return reason ? CUT_OFF[reason] : null;
}

/** What the server said a stop loses, by the session asked about: itself and
 *  the workers it takes along (convex closeAdvice.stopLosses, lib/stopLosses).
 *  Null when it could not say, which never reads as nothing to lose. */
export type StopLossesById = Record<string, StopLoss[] | null>;

/** What a review reads beside the rows: this window's sends the server has not
 *  echoed yet, and the server's own word where a row cannot be trusted. */
export type KillReviewFacts = { pending?: Record<string, Parameters<typeof convHasPendingSend>[0]>; losses?: StopLossesById };

/** The store as the review reads it. */
type ReviewState = { sessions: Record<string, InboxSession>; agentTasks?: unknown; pendingMessages?: unknown };

/** killReviewOf over the store as it stands. */
export function killReviewIn(st: ReviewState, sessions: InboxSession[], losses?: StopLossesById): SwitchLedger | null {
  return killReviewOf(sessions, Object.values(st.agentTasks ?? {}) as TaskRow[], Date.now(), st.sessions, { pending: st.pendingMessages as KillReviewFacts["pending"], losses });
}

/** The review a kill of `sessions` must show, or null when it may end them at
 *  once. A role's own session is not killed (its kill opens the retire
 *  question instead, store undoActions askRetireInstead), so it counts for
 *  nothing here; a persistent anchor's kill is dormancy that keeps its
 *  triggers and queue (convex cleanup.ts), so only what it would cut off counts. */
export function killReviewOf(sessions: InboxSession[], tasks: TaskRow[], now = Date.now(), rows: Record<string, InboxSession> = {}, facts: KillReviewFacts = {}): SwitchLedger | null {
  const killed = sessions.filter((s) => !s.standing_role_id);
  // The stop also reaches the selected agents' nested workers. Count each once.
  const selected = new Set(killed.map(s => s._id));
  for (const row of Object.values(rows)) {
    const parent = nestParentIdOf(row);
    // The server named this one's workers itself.
    if (parent && facts.losses?.[parent]) continue;
    if (parent && selected.has(parent) && !selected.has(row._id) && !row.standing_role_id && !row.inbox_killed_at) killed.push(row);
  }
  const known = new Map<string, StopLoss>();
  for (const s of [...killed]) {
    for (const loss of facts.losses?.[s._id] ?? []) {
      if (!known.has(loss._id) && !killed.some((k) => k._id === loss._id)) killed.push(rows[loss._id] ?? ({ _id: loss._id, title: loss.title ?? undefined } as InboxSession));
      known.set(loss._id, loss);
    }
  }
  const unchecked = killed.filter((s) => facts.losses?.[s._id] === null).map(titleOf);
  const cutOff = (s: InboxSession) => { const loss = known.get(s._id); return loss ? loss.reason && CUT_OFF[loss.reason] : cutOffOf(s, now); };
  const retiring = killed.filter((s) => !s.persistent);
  const cut = killed.flatMap((s) => { const lost = cutOff(s); return lost ? [{ s, lost }] : []; });
  const working = cut.map((c) => titleOf(c.s));
  const lost = [...new Set(cut.map((c) => c.lost))];
  const triggers = retiring.flatMap((s) => armedInjectTasksFor(tasks, s._id).map(taskDisplayTitle));
  const unsent = (s: InboxSession) => (known.get(s._id)?.queued ?? !!s.has_pending) || convHasPendingSend(facts.pending?.[s._id], now, answerHeldSince(s, now));
  const queued = retiring.filter(unsent).length;
  if (working.length === 0 && triggers.length === 0 && queued === 0 && unchecked.length === 0) return null;
  return killSessionsLedger({ total: killed.length, working, lost, triggers, queued, unchecked, ...(killed.length === 1 ? { subject: titleOf(killed[0]!) } : {}) });
}
