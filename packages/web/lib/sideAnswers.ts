// Side answers: `/btw <question>` in a conversation's composer, and the "Ask
// this session" panel that shows them: sending a question, and what a row
// shows (its answer, its failure in the panel's words, or pending). The
// composer command itself is parseSideQuestion (lib/builtinCommands).
//
// A side answer never reaches the agent or its transcript. The composer hands
// the question to askSideQuestion (sendSideQuestion here, toasted on the web), which paints a pending row in the
// sideAnswers collection at once; the askSideQuestion dispatch side effect
// (convex/sideAnswers.ts) stores it and the cheap model's answer replaces it.

import { humanizeConvexError, SIDE_ANSWER_EXPIRE_MS, type SideAnswerRow } from "@codecast/shared/contracts";
import { isConvexId, useInboxStore } from "../store/inboxStore";
import { settleEchoedSend } from "./decisionDiscussion";

export function newSideAnswerClientId(): string {
  const id = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `btw:${id}`;
}

/** How long an answer may stay pending before the panel stops claiming it is
 *  coming: the server's own bound, after which it settles the row failed itself. */
export const SIDE_ANSWER_STALL_MS = SIDE_ANSWER_EXPIRE_MS;
const NO_ANSWER = "No answer came back. Ask again.";

export type SideAnswerView =
  | { kind: "pending" }
  | { kind: "answered"; answer: string; citations: Array<{ line: number; message_id: string }>; unread?: { after: number; before: number } }
  | { kind: "failed"; message: string };

/** The rows the panel lists: a failed question asked again later shows once, as its retry. */
export function visibleSideAnswers(rows: readonly SideAnswerRow[], now: number): SideAnswerRow[] {
  return rows.filter((r, i) => sideAnswerView(r, now).kind !== "failed" || !rows.slice(i + 1).some((later) => later.question === r.question));
}

/** What a row shows now: its answer, its failure in the panel's words, or pending
 *  (until it has been pending long enough that the answer is not coming). */
export function sideAnswerView(row: SideAnswerRow, now: number): SideAnswerView {
  if (row.status === "answered" && row.answer !== undefined) {
    return { kind: "answered", answer: row.answer, citations: row.citations ?? [], ...(row.unread ? { unread: row.unread } : {}) };
  }
  if (row.status === "failed") return { kind: "failed", message: sideAnswerErrorText(row.error_code, row.error_message) };
  if (now - row.created_at > SIDE_ANSWER_STALL_MS) return { kind: "failed", message: NO_ANSWER };
  return { kind: "pending" };
}

/** A failure in the panel's words: the server's coded refusals, anything else as a retry. */
export function sideAnswerErrorText(code: string | undefined, message: string | undefined): string {
  switch (code) {
    case "RATE_LIMITED":
      return message ?? "You have asked a lot this hour. Try again later.";
    case "INVALID":
      return message ?? "That question could not be asked.";
    case "TIMEOUT":
      return NO_ANSWER;
    case "MODEL_FAILED":
      return message ?? "The model did not answer.";
    case "NOT_FOUND":
      return "This session could not be found.";
    case "FORBIDDEN":
      // The server's words when it gave them: a team without a BAA refuses a session its members can read.
      return message ?? "You do not have access to read this session.";
    case "UNAUTHENTICATED":
      return "Sign in to ask about this session.";
    default:
      return "Could not answer just now. Try again in a moment.";
  }
}

/** A refused send in plain words: the server's own refusal, and a backend
 *  without side answers (an older deploy) as "not available". */
export function sideRefusalText(refusal: string): string {
  const text = humanizeConvexError(refusal, "That question could not be asked.");
  return text === "Unknown dispatch action" ? "Side answers are not available here yet." : text;
}

const sending = new Map<string, Promise<string | null>>();

/** Ask a side question: it paints pending at once. A refusal takes the row back
 *  and resolves with the reason in plain words so the caller can show it (the
 *  web toasts it, lib/askSideQuestion; the phone writes it under its box). No
 *  toast here: this file is on the phone's bundle, which has no DOM toast. */
export function sendSideQuestion(conversationId: string, question: string): Promise<string | null> {
  const q = question.trim();
  if (!q) return Promise.resolve(null);
  // A session still on its stub id has no server row to read yet.
  if (!isConvexId(conversationId)) return Promise.resolve("This session is still starting. Ask again in a moment.");
  // The same question to the same session while its first send is still
  // settling is a double tap, not a second question: both callers get the one
  // send (Ask again on a failed row, a doubled Ask button).
  const key = `${conversationId}\n${q}`;
  const inFlight = sending.get(key);
  if (inFlight) return inFlight;
  const clientId = newSideAnswerClientId();
  const send = settleEchoedSend(
    useInboxStore.getState().askSideQuestion(conversationId, q, clientId),
    () => useInboxStore.getState().dropSideAnswer(clientId),
  ).then((refusal) => (refusal ? sideRefusalText(refusal) : null)).finally(() => { sending.delete(key); });
  sending.set(key, send);
  return send;
}
