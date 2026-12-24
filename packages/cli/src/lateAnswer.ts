// An answer to a plan or a question that arrives after what it answers has gone.
//
// A card's answer is a list of keys (or typed words) for whatever is open when it
// lands. Sent from a phone that was offline, or retried, it lands late: a plan's
// "Start" pressed "1" on a permission for `rm -rf dist`, which is Yes. So an answer
// names the call it answers (`tool_use_id`, pollMessage.ts) and is pressed only while
// that call is the one still waiting. This module judges that, for the tmux path (the
// transcript) and the Claude SDK path (its pending requests), and says so to the
// person when it refuses. Loaded on first use, never from the boot graph.
//
// An answer without an id (an older app, or a scraped terminal dialog, which is no
// call of the agent's) is judged by time: refused when it was sent before the call
// that waits now opened, pressed as before otherwise.

import * as fs from "fs";
import { ANSWER_TOO_LATE_SUBTYPE, formatLateAnswerNotice } from "@codecast/shared/contracts/lateAnswer";
import type { PollMessage } from "./pollMessage.js";
import { answerSentAt } from "./pendingPromptHold.js";
import { UndeliverableMessageError } from "./terminalHold.js";

/**
 * The server stamps when an answer was sent and this machine stamps when a call
 * opened: two clocks. An answer sent less than this before the call opened is too
 * close to tell from one sent just after it, and is pressed as before. Machine clocks
 * on NTP agree within a second or two, a few minutes off is a broken clock. A late
 * answer from a phone that lost its connection is minutes or hours behind, so half a
 * minute catches those and costs a refusal only on a machine whose clock runs more
 * than that ahead.
 */
export const ANSWER_CLOCK_SKEW_MS = 30_000;

/** How long the transcript may take to show a call whose card is already on screen. */
const TRANSCRIPT_LAG_MS = 2_000;
const TRANSCRIPT_RETRY_MS = 200;
/** Read from the end: a call that waits for the person is the newest thing in the file. */
const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;

export type LateReason =
  | "no-longer-waiting"
  | "another-waits"
  | "not-in-transcript"
  | "sent-before-open";

const SENTENCE: Record<LateReason, string> = {
  "no-longer-waiting": "the agent is not waiting on that request any more",
  "another-waits": "the agent is waiting on a different request now",
  "not-in-transcript": "the session's transcript does not show that request",
  "sent-before-open": "it was sent before the request the agent is waiting on now opened",
};

/** Thrown instead of pressing a key. Terminal (never retried): a retry only gets later. */
export class LateAnswerError extends UndeliverableMessageError {
  constructor(readonly reason: LateReason, readonly poll: PollMessage) {
    super(`late answer: ${SENTENCE[reason]}`);
  }
}

/** What the person is told: nothing was pressed, why, and the words they wrote, kept. */
export function lateAnswerNotice(err: LateAnswerError): string {
  const { poll } = err;
  const what = poll.display ? `Your answer "${poll.display}"` : "Your answer";
  return formatLateAnswerNotice({ said: `${what} came too late and was not sent: ${SENTENCE[err.reason]}. No key was pressed.`, notes: (poll.text ?? "").trim() });
}

/** The delivery loop settled this message as undeliverable: say so in the session when it was a late answer. */
export async function tellLateAnswer(
  sync: { addMessage(m: { conversationId: string; role: "system"; subtype: string; timestamp: number; content: string }): Promise<unknown> },
  conversationId: string,
  err: unknown,
): Promise<void> {
  if (!(err instanceof LateAnswerError)) return;
  await sync.addMessage({ conversationId, role: "system", subtype: ANSWER_TOO_LATE_SUBTYPE, timestamp: Date.now(), content: lateAnswerNotice(err) });
}

const tooOld = (sentAt: number | undefined, openedAt: number | null | undefined): boolean =>
  sentAt !== undefined && !!openedAt && sentAt < openedAt - ANSWER_CLOCK_SKEW_MS;

// ---- the Claude SDK path: the host's pending requests are the truth ----

type SdkPending = { toolUseId: string; createdAt: number };

/**
 * `pending` is every request Claude is blocked on (a permission, a question, a plan) and `question` the
 * question or plan among them that the answer would go to. With an id, that must be the call it names. Without
 * one, the answer must not predate it, or, when only permissions wait, the newest of them. With nothing pending
 * the person's own words still go in as a message, as they do at a terminal whose menu has closed. A grok host
 * numbers its calls itself, so only time is judged there.
 */
export function lateSdkAnswer(poll: PollMessage, pending: readonly SdkPending[], question: SdkPending | undefined, sentAt: number | undefined, agent?: string): LateAnswerError | null {
  if (!pending.length && (poll.text ?? "").trim()) return null;
  const id = agent === "grok" ? undefined : poll.tool_use_id;
  if (id) return question?.toolUseId === id ? null : new LateAnswerError(pending.length ? "another-waits" : "no-longer-waiting", poll);
  const opened = question?.createdAt ?? Math.max(0, ...pending.map((p) => p.createdAt));
  return tooOld(sentAt, opened) ? new LateAnswerError("sent-before-open", poll) : null;
}

// ---- the tmux path: the transcript shows which call has no result ----

type Call = { id: string; name: string; at: number | null; message: string | null };

/** The tool calls of a Claude transcript's tail, and which of them still have no result. */
export function scanTranscript(text: string): { seen: Set<string>; unresolved: Call[] } {
  const calls: Call[] = [];
  const resolved = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.includes("tool_use")) continue;
    let row: any;
    try { row = JSON.parse(line); } catch { continue; }
    if (row?.isSidechain) continue;
    const content = row?.message?.content;
    if (!Array.isArray(content)) continue;
    const at = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
    for (const block of content) {
      if (row.type === "assistant" && block?.type === "tool_use" && typeof block.id === "string") calls.push({ id: block.id, name: String(block.name ?? ""), at: Number.isFinite(at) ? at : null, message: row.message?.id ?? null });
      else if (row.type === "user" && block?.type === "tool_result" && typeof block.tool_use_id === "string") resolved.add(block.tool_use_id);
    }
  }
  return { seen: new Set([...calls.map((c) => c.id), ...resolved]), unresolved: calls.filter((c) => !resolved.has(c.id)) };
}

/**
 * The call the terminal shows a menu for: the first call without a result among the calls of
 * the newest assistant message. A call an interrupted turn left open long ago is not in that
 * message. A question can run beside calls that take their time (a subagent, a fetch), so when
 * the screen shows the agent's question menu (`onQuestion`) the first open question is meant.
 */
export function waitingCall(unresolved: readonly Call[], onQuestion = false): Call | null {
  const newest = unresolved[unresolved.length - 1];
  if (!newest) return null;
  const batch = newest.message === null ? [newest] : unresolved.filter((c) => c.message === newest.message);
  return (onQuestion && batch.find((c) => c.name === "AskUserQuestion")) || batch[0];
}

export function judgeTmux(poll: PollMessage, scan: { seen: Set<string>; unresolved: Call[] }, sentAt: number | undefined, onQuestion = false): LateAnswerError | null {
  const waiting = waitingCall(scan.unresolved, onQuestion);
  const id = poll.tool_use_id;
  if (!id) return tooOld(sentAt, waiting?.at) ? new LateAnswerError("sent-before-open", poll) : null;
  if (!scan.seen.has(id)) return new LateAnswerError("not-in-transcript", poll);
  if (!waiting || !scan.unresolved.some((c) => c.id === id)) return new LateAnswerError("no-longer-waiting", poll);
  return waiting.id === id ? null : new LateAnswerError("another-waits", poll);
}

function readTail(file: string): string | null {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const text = buf.toString("utf8");
      return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

export type TmuxAnswerDeps = {
  tmuxExec: (args: string[]) => Promise<{ stdout: string }>;
  findSessionFile: (sessionId: string) => Promise<{ path: string } | null>;
  log: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Called right before the first key of a poll answer goes into a Claude pane (words with no menu open press
 * none, and go in as a message as before). `onQuestion`: the pane shows the agent's question menu. Throws
 * LateAnswerError when the answer is not for what waits. A call the card is already
 * showing can still be missing from the file for a moment (the transcript is written
 * behind the screen), so a missing id is looked for again for TRANSCRIPT_LAG_MS before it
 * counts. When the pane names no session or the file cannot be read there is nothing to
 * judge by, and the answer goes as it did before this check (the log says so): a screen
 * we cannot compare with must not make every card in that session unanswerable.
 * Only Claude panes are judged: other agents write transcripts in other shapes.
 */
export async function refuseLateTmuxAnswer(target: string, poll: PollMessage, agentType: string | undefined, messageId: string | undefined, onQuestion: boolean, deps: TmuxAnswerDeps): Promise<void> {
  if (agentType !== undefined && agentType !== "claude") return;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const sessionId = (await deps.tmuxExec(["display-message", "-p", "-t", target, "#{@codecast_session_id}"]).catch(() => ({ stdout: "" }))).stdout.trim();
  const file = sessionId ? await deps.findSessionFile(sessionId).catch(() => null) : null;
  let text = file ? readTail(file.path) : null;
  if (text === null) {
    deps.log(`[late-answer] no transcript to judge a poll answer for ${target} by (${sessionId ? "file unreadable" : "pane names no session"}); pressing it as before`);
    return;
  }
  let scan = scanTranscript(text);
  for (let waited = 0; poll.tool_use_id && !scan.seen.has(poll.tool_use_id) && waited < TRANSCRIPT_LAG_MS; waited += TRANSCRIPT_RETRY_MS) {
    await sleep(TRANSCRIPT_RETRY_MS);
    text = readTail(file!.path) ?? text;
    scan = scanTranscript(text);
  }
  const late = judgeTmux(poll, scan, answerSentAt(messageId), onQuestion);
  if (late) {
    deps.log(`[late-answer] refused a poll answer for ${target}: ${SENTENCE[late.reason]}`);
    throw late;
  }
}
