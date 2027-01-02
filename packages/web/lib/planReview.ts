// The rules of a plan waiting for approval, in one place for the web card
// (components/conversation/blocks) and the phone's (mobile PlanModeCard): which
// key answers what, the poll payload, the plan's title, the key its notes sit
// under, and when the card is live. Pure: no store, no React.
import { isAskTool, isExitPlanTool } from "@codecast/shared/render";
import { failureLine } from "./modernRow";
import { planLookOf, planUnderRevision, type PlanLook } from "@codecast/shared/contracts/planReview";
import { buildKeysPayload } from "./pollPayload";
import { formatPlanFeedback } from "./quoteFormat";

export { isExitPlanTool };
export { planPlace } from "./planPlace";
export { planUnderRevision };

export type PlanAnswer = "clear" | "keep" | "changes";

/** The menu key each answer presses in the terminal; the SDK runner reads the same
 *  keys (cli claudeSdk/pollAnswer.ts: 1, 2, 3 start, 4 asks for changes). */
export const PLAN_KEYS: Record<PlanAnswer, string> = { clear: "1", keep: "3", changes: "4" };

/** What the sent message says in the transcript. */
export const PLAN_DISPLAY: Record<PlanAnswer, string> = {
  clear: "Start (clear context)",
  keep: "Start (keep context)",
  changes: "Requested changes",
};

/** What a folded card says was answered from it. */
export const PLAN_CHOICE: Record<PlanAnswer, string> = {
  clear: "Start, clear context",
  keep: "Start, keep context",
  changes: "Requested changes",
};

const PLAN_NOTES_SUFFIX = "#plan";

export const isEnterPlanTool = (name: string): boolean => name === "EnterPlanMode" || name === "enter_plan_mode";

/** Whether a message carries a question or a plan, whose answers are pressed inside it. */
export const holdsAnswers = (calls: ReadonlyArray<{ name: string }> | null | undefined): boolean => !!calls?.some((c) => isExitPlanTool(c.name) || isAskTool(c.name));

/** The review batch key a plan's notes sit under. It is the message's own id plus a
 *  suffix, so the notes never mix with the notes on that message's prose. */
export const planNotesKey = (messageId: string): string => `${messageId}${PLAN_NOTES_SUFFIX}`;

/** Whether a pending comment is a note on a plan. */
export const isPlanNote = (c: { messageId?: string | null }): boolean => !!c.messageId && c.messageId.endsWith(PLAN_NOTES_SUFFIX);

/** The plan markdown an ExitPlanMode call carries; "" when the input is cut off, has none, or only blanks. */
export function planOfInput(input: string): string {
  try {
    const plan = JSON.parse(input)?.plan;
    return typeof plan === "string" && plan.trim() ? plan : "";
  } catch {
    return "";
  }
}

/** Whether there is a plan to read. A call whose input is empty or cut off has none, and
 *  nobody can approve what they cannot read: it takes only a request for changes. */
export const planHasText = (plan: string): boolean => plan.trim().length > 0;

/** A plan's title: its first heading, else its first line. */
export function planTitle(plan: string): string | undefined {
  return plan.match(/^#+\s+(.+)$/m)?.[1] ?? plan.split("\n").find((l) => l.trim())?.trim();
}

/** The poll message that answers a waiting plan. `notes` is the compiled batch of the
 *  plan's notes, for a request for changes. `toolUseId` is the plan's own call: the
 *  daemon presses the key only while that call waits (cli/lateAnswer). */
export function planAnswerPayload(answer: PlanAnswer, notes = "", toolUseId?: string): string {
  return buildKeysPayload([PLAN_KEYS[answer]], PLAN_DISPLAY[answer], toolUseId, answer === "changes" ? formatPlanFeedback(notes) : undefined);
}

/**
 * Whether a plan card offers its answers. The call is an exit with no result yet,
 * the viewer may answer the session, and nothing was sent from this card. `current`
 * is whether the plan is the last thing the agent wrote (planPlace): the keys of
 * one it moved past would land on whatever it asks now.
 */
export function planWaiting(o: { exit: boolean; resulted: boolean; canAnswer: boolean; sent: boolean; current: boolean }): boolean {
  return o.exit && !o.resulted && o.canAnswer && !o.sent && o.current;
}

/** Request changes needs a note once the plan can be quoted. */
export const planCanRequestChanges = (quotable: boolean, notes: number): boolean => !quotable || notes > 0;

/** What a plan's result says, for the folded line: the harness's first line, or
 *  "rejected" for an error with no words. Null while there is no result. */
export function planOutcome(result: { content?: string; is_error?: boolean } | undefined): string | null {
  if (!result) return null;
  return result.is_error ? failureLine(result.content) || "rejected" : failureLine(result.content);
}

const squash = (s: string): string => s.replace(/\s+/g, " ").trim();

/** Whether a plan's result holds these notes: Claude was sent back with them, so they were
 *  delivered even when neither the queue nor the card remembers sending them (the app was closed). */
export const planResultCarries = (result: { content?: string } | undefined, notes: string): boolean =>
  !!squash(notes) && squash(result?.content ?? "").includes(squash(notes));

// ── Plan review rounds (convex lib/planReview*.ts) ───────────────────────────
// An agent that ran `cast plan review <file>` waits on a card whose row carries
// `plan_review`. The plan's page is the screen: Approve and Request changes
// answer that card, a newer round replaces it.

/** The card's two options, in the order the server asks them. */
export const PLAN_APPROVE = 0;
export const PLAN_CHANGES = 1;

/** The part of a decision row the plan screen reads. */
export type PlanReviewRow = {
  _id: string;
  status: string;
  answer_index?: number;
  conversation_id?: string;
  plan_review?: { plan_id: string; round: number; hash: string } | null;
  /** The asking session ended or was killed (convex planReviewFor): nobody waits for an answer. */
  asker_ended?: boolean;
  /** The session this card asks in can no longer take the answer: ended, killed or gone (shared planSessionGone, stamped by the server on every feed's row). Not the same as `asker_ended`, which also counts a session a person only closed. */
  asker_gone?: boolean;
  /** Who answered it, and the route (convex lib/answerRoute.ts): `agent_tab` for an answer pressed in a tab an agent drives. */
  answered_by?: { kind: string; id: string; via?: string; agent_tab?: boolean } | null;
  /** The agent's own words when it took the card back (cast decide cancel --reason). */
  withdrawn_reason?: string;
  /** Whom the card asks (else its owner): the people who may answer it (shared personMayResolve). */
  asked_user_ids?: string[];
  user_id?: string;
};

/** Where a plan's review stands: waiting for the person, sent back for changes (the agent is editing), approved,
 *  dismissed by the person (the agent still waits), taken back by the agent, or its session ended. */
export type PlanStanding = PlanLook;

export type PlanReviewView = { row: PlanReviewRow; round: number; hash: string; standing: PlanStanding };

/** The newest round's card of one plan, from the rows the store holds. Null when the plan was never asked for review. */
export function planReviewOf(rows: Iterable<PlanReviewRow | undefined>, planId: string): PlanReviewView | null {
  let best: PlanReviewRow | null = null;
  // The newest round's card, an open one before a settled one of the same round (the server's rule, convex planLook).
  const open = (r: PlanReviewRow) => r.status === "pending" || r.status === "checking";
  for (const r of rows) {
    if (!r?.plan_review || String(r.plan_review.plan_id) !== planId) continue;
    if (!best || r.plan_review.round > best.plan_review!.round || (r.plan_review.round === best.plan_review!.round && open(r) && !open(best))) best = r;
  }
  if (!best) return null;
  const { round, hash } = best.plan_review!;
  // The server's own rule for a session that cannot take the answer (asker_gone); a row from before it was stamped falls back to the queue's word.
  return { row: best, round, hash, standing: planLookOf({ ...best, asker_ended: best.asker_gone ?? best.asker_ended }) };
}

/** What the plan's page reads of its cards, as one string: this plan's own rows by the fields the bar and the page draw from. A change to any other decision leaves it as it was, so it wakes nothing. */
export function planReviewSig(rows: Record<string, PlanReviewRow | undefined>, planId: string): string {
  let sig = "";
  for (const id in rows) {
    const r = rows[id];
    if (r?.plan_review && String(r.plan_review.plan_id) === planId) sig += `${r._id}|${r.plan_review.round}|${r.plan_review.hash}|${r.status}|${r.answer_index ?? ""}|${r.asker_ended ? 1 : 0}${r.asker_gone === undefined ? "" : r.asker_gone ? "g" : "a"}|${r.answered_by?.agent_tab ? 1 : 0}|${r.conversation_id ?? ""}|${r.withdrawn_reason ?? ""}|${r.user_id ?? ""}|${r.asked_user_ids?.join(",") ?? ""};`;
  }
  return sig;
}

/** Where a plan review card opens: the plan's page, in review. */
export const planReviewHref = (planId: string): string => `/plans/${planId}`;

/** The one option a plan review card offers wherever a card is answered (the decision card, the dock): Open, which goes
 *  to the plan's page. Null for any other decision, whose options are its own. */
export const planCardOptions = (planId: string | null, open: string): Array<{ label: string; description: undefined; index: number }> | null => (planId ? [{ label: open, description: undefined, index: 0 }] : null);

/** Where pressing that option goes: the plan's page. Null for any other decision, which answers in place. */
export const planCardRoute = (planId: string | null): string | null => (planId ? planReviewHref(planId) : null);

/** What the server said to an answer it refused (convex answerPlanReview): the plan screen's notice. */
export type PlanAnswerRefusal = "superseded" | "stale" | "no_notes" | "gone" | "too_many" | "not_taken";

export function planAnswerRefusal(result: unknown): { refused: PlanAnswerRefusal; round?: number; count?: number; error?: string } | null {
  const r = result as { refused?: unknown; round?: unknown; over?: unknown; count?: unknown; error?: unknown } | null | undefined;
  const refused = r?.refused;
  if (refused !== "superseded" && refused !== "stale" && refused !== "no_notes" && refused !== "gone" && refused !== "too_many" && refused !== "not_taken") return null;
  const count = typeof r?.over === "number" ? r.over : typeof r?.count === "number" ? r.count : undefined;
  return { refused, ...(typeof r?.round === "number" ? { round: r.round } : {}), ...(count !== undefined ? { count } : {}), ...(typeof r?.error === "string" ? { error: r.error } : {}) };
}

/** The poll a message carries, or null when it is not one. */
function pollOf(content: string | null | undefined): { keys?: unknown; display?: unknown; tool_use_id?: unknown } | null {
  const text = (content ?? "").trim();
  if (!text.startsWith("{") || !text.includes("__cc_poll")) return null;
  try {
    const poll = JSON.parse(text);
    return poll?.__cc_poll ? poll : null;
  } catch {
    return null;
  }
}

/** Which answer a message sent from a plan card is, or null when it is not one. The
 *  display line names it, so a row read back from the queue or the store says the same. */
export function planAnswerOf(content: string | null | undefined): PlanAnswer | null {
  const poll = pollOf(content);
  const key = Array.isArray(poll?.keys) ? poll.keys[0] : undefined;
  return (Object.keys(PLAN_DISPLAY) as PlanAnswer[]).find((a) => PLAN_DISPLAY[a] === poll?.display && key === PLAN_KEYS[a]) ?? null;
}

type PlanRow = { _id: string; _clientId?: string; client_id?: string; role?: string; content?: string; timestamp: number; _isFailed?: true; _isSettled?: true; tool_calls?: ReadonlyArray<{ id: string }> | null };

/** A send from a plan card may be stamped a little before the plan's own row (two clocks). */
const PLAN_ANSWER_SLACK_MS = 3000;

/** Whether these rows hold the plan's own call. */
export const planHeld = (messages: ReadonlyArray<Pick<PlanRow, "tool_calls">> | undefined, callId: string): boolean =>
  !!messages?.some((m) => m.tool_calls?.some((c) => c.id === callId));

/**
 * The queued answer this plan was sent, found among the conversation's unsent and
 * not yet echoed messages: the newest plan answer that names this call. One that
 * names no call (an older app sent it) counts when it was written after the plan,
 * which takes the plan's own row. It outlives the card's memory, so a card drawn
 * again after the app restarts reads "answered" from the saved queue and does not
 * offer a second answer.
 */
export function planAnswerRow<R extends PlanRow>(messages: ReadonlyArray<PlanRow> | undefined, pending: ReadonlyArray<R> | undefined, callId: string): R | undefined {
  const plan = messages?.find((m) => m.tool_calls?.some((c) => c.id === callId));
  for (let i = (pending?.length ?? 0) - 1; i >= 0; i--) {
    const row = pending![i];
    if (row.role !== "user" || !planAnswerOf(row.content)) continue;
    const names = pollOf(row.content)?.tool_use_id;
    if (names ? names === callId : !!plan && row.timestamp >= plan.timestamp - PLAN_ANSWER_SLACK_MS) return row;
  }
  return undefined;
}

/** What a card remembers of the answer it sent: which one, under which client id, and
 *  whether its row was seen settled, so the server had it. */
export type PlanSent = { answer: PlanAnswer; clientId: string; settled?: true };

/**
 * Whether an answer that is in the queue no more went to the agent: its row was
 * settled before it left, or the transcript echoes it. Leaving the queue says
 * nothing by itself, since a cancelled answer leaves it the same way.
 */
export const planAnswerWent = (sent: PlanSent | undefined, messages: ReadonlyArray<Pick<PlanRow, "client_id">> | undefined): boolean =>
  !!sent && (!!sent.settled || !!messages?.some((m) => m.client_id === sent.clientId));

/** Where a plan's answer stands: not sent (or cancelled before it went), on its way,
 *  refused (it can be sent again), or delivered. `went` is planAnswerWent, for one the queue holds no more. */
export type PlanSendState = "none" | "flight" | "failed" | "delivered";

export function planSendState(row: { _isFailed?: true; _isSettled?: true } | undefined, went: boolean): PlanSendState {
  if (row?._isFailed) return "failed";
  if (row?._isSettled) return "delivered";
  if (row) return "flight";
  return went ? "delivered" : "none";
}

/**
 * What becomes of a plan's notes (the quotes on its text, kept in the batch under its
 * own key). They are the person's words, so none is ever dropped unsent:
 *  - "drop": a Request changes that went out carried them, by the queue or by the plan's own result.
 *  - "move": the plan can no longer take them (answered elsewhere, passed by, or
 *    started without them), so they join the message's ordinary comments, which the
 *    next message carries.
 *  - "keep": the plan still waits, or its answer is on its way or can be sent again.
 */
export function planNotesFate(o: { exit: boolean; stale: boolean; sent: PlanAnswer | null; state: PlanSendState; carried?: boolean }): "keep" | "drop" | "move" {
  if (!o.exit) return "keep";
  if (o.carried) return "drop";
  if (o.state === "delivered") return o.sent === "changes" ? "drop" : "move";
  if (o.state === "flight") return "keep";
  return o.stale ? "move" : "keep";
}
