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
import * as path from "path";
import { ANSWER_TOO_LATE_SUBTYPE, formatLateAnswerNotice } from "@codecast/shared/contracts/lateAnswer";
import { defaultConfigDir } from "./config/configDir.js";
import { isAskUserQuestionMenu, type InteractivePrompt } from "./interactivePrompt.js";
import type { PlanRefusal } from "./planMenu.js";
import type { PollMessage } from "./pollMessage.js";
import { answerSentAt } from "./pendingPromptHold.js";
import { isSafeStatusSessionId } from "./statusSpool.js";
import { UndeliverableMessageError } from "./terminalHold.js";

/**
 * An answer's send time comes from the phone or browser it was written on, or from the
 * server when it got there (answerSentAt), and this machine stamps when a call opened:
 * two clocks. An answer sent less than this before the call opened is too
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

/** The answer was for something that has gone. */
export type LateReason =
  | "no-longer-waiting"
  | "another-waits"
  | "not-in-transcript"
  | "sent-before-open";

/** The menu on screen has no line that says what the answer means (planMenu.ts). */
export type RefusedReason = LateReason | PlanRefusal;

const SENTENCE: Record<RefusedReason, string> = {
  "no-longer-waiting": "the agent is not waiting on that request any more",
  "another-waits": "the agent is waiting on a different request now",
  "not-in-transcript": "the session's transcript does not show that request",
  "sent-before-open": "it was sent before the request the agent is waiting on now opened",
  "above-nine": "an option numbered above 9 cannot be picked together with others from here",
  "menu-unread": "Claude's menu could not be read whole in this window",
  "no-clear-line": "Claude's menu has no line that clears the context",
  "no-keep-line": "Claude's menu has no line that starts with the context kept",
  "no-changes-line": "Claude's menu has no line that asks for changes",
  "no-such-line": "the menu on screen has no line that says that",
  "not-a-line": "a typed answer has to be one whole line of the menu on screen, or that line's number",
  "two-lines": "more than one line of the menu on screen says that, and none was guessed",
  "number-alone": "a number alone names no line of Claude's plan menu",
};

const isPlanRefusal = (reason: RefusedReason): reason is PlanRefusal => !(reason in LATE_REASONS);
const LATE_REASONS: Record<LateReason, true> = { "no-longer-waiting": true, "another-waits": true, "not-in-transcript": true, "sent-before-open": true };

/** Thrown instead of pressing a key. Terminal (never retried): a retry only gets later, and the menu does not change. */
export class LateAnswerError extends UndeliverableMessageError {
  constructor(readonly reason: RefusedReason, readonly poll: PollMessage) {
    super(`${isPlanRefusal(reason) ? "answer not sent" : "late answer"}: ${SENTENCE[reason]}`);
  }
}

/** What the person is told: nothing was pressed, why, and the words they wrote, kept. */
export function lateAnswerNotice(err: LateAnswerError): string {
  const { poll } = err;
  // Words the person typed that the daemon read as an option (typedPollAnswer) keep their own text: the option's label is not what they wrote.
  const what = poll.typed ? "Your message" : poll.display ? `Your answer "${poll.display}"` : "Your answer";
  // Not known to be late: a menu with no line for it says so in its own words.
  const said = isPlanRefusal(err.reason) ? `${what} was not sent: ${SENTENCE[err.reason]}. No key was pressed.` : `${what} came too late and was not sent: ${SENTENCE[err.reason]}. No key was pressed.`;
  return formatLateAnswerNotice({ said, notes: (poll.typed ?? poll.text ?? "").trim(), call: poll.tool_use_id });
}

/** The delivery loop settled this message as undeliverable: say so in the session when it was a late answer. */
export async function tellLateAnswer(
  sync: { addMessage(m: { conversationId: string; messageUuid: string; role: "system"; subtype: string; timestamp: number; content: string }): Promise<unknown> },
  conversationId: string,
  err: unknown,
  messageId: string,
): Promise<void> {
  if (!(err instanceof LateAnswerError)) return;
  // One id per answer: offered again before its cancel lands, it is still told once.
  await sync.addMessage({ conversationId, messageUuid: `answer-too-late-${messageId}`, role: "system", subtype: ANSWER_TOO_LATE_SUBTYPE, timestamp: Date.now(), content: lateAnswerNotice(err) });
}

/**
 * The delivery loop settled this message as undeliverable: cancel it, and for a late answer say so in the
 * session first. The cancel waits for the notice to be stored: the row holds the person's words until
 * then, so a notice that fails to save loses nothing (the message is not cancelled and comes round again).
 */
export async function cancelUndeliverable(
  sync: Parameters<typeof tellLateAnswer>[0] & { cancelPendingMessage(messageId: string): Promise<unknown> },
  msg: { _id: string; conversation_id: string },
  err: unknown,
): Promise<void> {
  await tellLateAnswer(sync, msg.conversation_id, err, msg._id);
  await sync.cancelPendingMessage(msg._id);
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
type Scan = {
  seen: Set<string>;
  unresolved: Call[];
  /** The newest assistant message. The agent says nothing more while a call waits, so an open call of an older one was left behind. */
  newest: string | null;
};
/** The menu the pane shows, as the scrape reads it. */
type Screen = Pick<InteractivePrompt, "question" | "options" | "isConfirmation" | "unnumbered" | "askUserQuestion"> | null;

/** The tool calls of a Claude transcript's tail, and which of them still have no result. */
export function scanTranscript(text: string): Scan {
  const calls: Call[] = [];
  const resolved = new Set<string>();
  let newest: string | null = null;
  for (const line of text.split("\n")) {
    if (!line.includes("tool_use") && !line.includes('"assistant"')) continue;
    let row: any;
    try { row = JSON.parse(line); } catch { continue; }
    if (row?.isSidechain) continue;
    if (row?.type === "assistant") newest = row.message?.id ?? null;
    const content = row?.message?.content;
    if (!Array.isArray(content)) continue;
    const at = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
    for (const block of content) {
      if (row.type === "assistant" && block?.type === "tool_use" && typeof block.id === "string") calls.push({ id: block.id, name: String(block.name ?? ""), at: Number.isFinite(at) ? at : null, message: row.message?.id ?? null });
      else if (row.type === "user" && block?.type === "tool_result" && typeof block.tool_use_id === "string") resolved.add(block.tool_use_id);
    }
  }
  return { seen: new Set([...calls.map((c) => c.id), ...resolved]), unresolved: calls.filter((c) => !resolved.has(c.id)), newest };
}

/**
 * The call the terminal shows a menu for: the first call without a result among the calls of
 * the newest assistant message. A call an interrupted turn left open long ago is not in that
 * message. A question can run beside calls that take their time (a subagent, a fetch), so when
 * the screen shows the agent's question menu (`onQuestion`) the first open question is meant.
 */
export function waitingCall(scan: Pick<Scan, "unresolved" | "newest">, onQuestion = false): Call | null {
  const last = scan.unresolved[scan.unresolved.length - 1];
  if (!last || (last.message !== null && scan.newest !== null && last.message !== scan.newest)) return null;
  const batch = last.message === null ? [last] : scan.unresolved.filter((c) => c.message === last.message);
  return (onQuestion && batch.find((c) => c.name === "AskUserQuestion")) || batch[0];
}

const onQuestion = (screen: Screen): boolean => !!screen && isAskUserQuestionMenu(screen);

/** A permission ("Do you want to ..." over "Yes") or a terminal dialog. The words alone are not enough: an agent asks "Do you want to use Redis or Postgres?" too. */
const isPermissionScreen = (screen: NonNullable<Screen>): boolean =>
  !!screen.isConfirmation || !!screen.unnumbered || (/\bdo you want to\b/i.test(screen.question) && screen.options.some((o) => /^\s*yes\b/i.test(o.label)));
/** The plan's own menu ("Would you like to proceed?" over "auto-accept edits" and "keep planning"): a question's answer must not land on it either. */
const isPlanScreen = (screen: NonNullable<Screen>): boolean =>
  /\b(?:would you like to proceed|ready to code)\b/i.test(screen.question) && screen.options.some((o) => /\b(?:auto-accept|manually approve|keep planning|clear context)\b/i.test(o.label));

/**
 * Whether the pane shows a menu that cannot be `call`'s. The transcript trails the screen: a question
 * answered at the terminal can still look open in it while the next call's permission is already drawn.
 * Both a question and a plan are refused only on a screen that is clearly another dialog (a permission, a
 * terminal dialog, and for a question the plan's menu too), never because a menu is worded in a way we
 * have not met: Claude Code ends its question menu with "Type something else" now, "Type something"
 * before, and the next wording must not refuse good answers and leave the agent blocked. A plan is also
 * refused on the question menu.
 */
export function screenIsAnothers(call: Pick<Call, "name">, screen: Screen): boolean {
  if (!screen) return false;
  if (call.name === "AskUserQuestion") return !onQuestion(screen) && (isPermissionScreen(screen) || isPlanScreen(screen));
  if (call.name !== "ExitPlanMode") return false;
  return onQuestion(screen) || isPermissionScreen(screen);
}

/** `askedAt`: when the hook last saw the agent ask a question (askSidecarAt), for a question the transcript does not hold yet. */
export function judgeTmux(poll: PollMessage, scan: Scan, sentAt: number | undefined, screen: Screen = null, askedAt: number | null = null): LateAnswerError | null {
  const waiting = waitingCall(scan, onQuestion(screen));
  const id = poll.tool_use_id;
  if (!id) return tooOld(sentAt, openedAt(waiting, screen, askedAt)) ? new LateAnswerError("sent-before-open", poll) : null;
  if (!scan.seen.has(id)) return new LateAnswerError("not-in-transcript", poll);
  if (!waiting || !scan.unresolved.some((c) => c.id === id)) return new LateAnswerError("no-longer-waiting", poll);
  return waiting.id === id && !screenIsAnothers(waiting, screen) ? null : new LateAnswerError("another-waits", poll);
}

/** When the call behind the open menu opened, null while nothing says. */
function openedAt(waiting: Call | null, screen: Screen, askedAt: number | null): number | null {
  return (onQuestion(screen) && waiting?.name !== "AskUserQuestion" ? askedAt : null) ?? waiting?.at ?? null;
}

/**
 * Claude Code writes a question into the transcript only once it is answered, so while one is open the
 * file does not show it. The status hook drops each question into ask-input/<session>.json as it is
 * asked, and that file's time is when the question opened.
 */
function askSidecarAt(sessionId: string): number | null {
  if (!isSafeStatusSessionId(sessionId)) return null;
  try { return fs.statSync(path.join(defaultConfigDir(), "ask-input", `${sessionId}.json`)).mtimeMs; } catch { return null; }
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

export type TmuxAnswerDeps<P extends Screen = Screen> = {
  tmuxExec: (args: string[]) => Promise<{ stdout: string }>;
  /** The menu on the pane now: read again after the wait for the transcript, right before the first key. */
  readScreen?: () => Promise<P>;
  findSessionFile: (sessionId: string) => Promise<{ path: string } | null>;
  log: (line: string) => void;
  /** The answer names its call, and that call is the one still waiting. */
  onConfirmed?: () => void;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Called right before the first key of a poll answer goes into a Claude pane (words with no menu open press
 * none, and go in as a message as before). `screen`: the menu the pane shows. `delivery`: the message's own
 * id and the session it is delivered to; that session wins over the pane's `@codecast_session_id` stamp,
 * which nothing updates after `/clear`. Returns the menu as it is when the answer passes (read again when
 * the check had to wait, so the keys go by what is on screen, not by what was). Throws
 * LateAnswerError when the answer is not for what waits. A call the card is already
 * showing can still be missing from the file for a moment (the transcript is written
 * behind the screen), so a missing id is looked for again for TRANSCRIPT_LAG_MS before it
 * counts. An answer without an id waits the same way when a menu is open, nothing says yet
 * when it opened, and the answer is old enough to be late at all. When the pane names no session or the file cannot be read there is nothing to
 * judge by, and the answer goes as it did before this check (the log says so): a screen
 * we cannot compare with must not make every card in that session unanswerable.
 * Only Claude panes are judged: other agents write transcripts in other shapes.
 */
export async function refuseLateTmuxAnswer<P extends Screen>(target: string, poll: PollMessage, agentType: string | undefined, delivery: { messageId?: string; sessionId?: string } | undefined, screen: P, deps: TmuxAnswerDeps<P>): Promise<P> {
  if (agentType !== undefined && agentType !== "claude") return screen;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const stamped = delivery?.sessionId ? "" : (await deps.tmuxExec(["display-message", "-p", "-t", target, "#{@codecast_session_id}"]).catch(() => ({ stdout: "" }))).stdout.trim();
  const sessionId = delivery?.sessionId || stamped;
  const file = sessionId ? await deps.findSessionFile(sessionId).catch(() => null) : null;
  let text = file ? readTail(file.path) : null;
  if (text === null) {
    deps.log(`[late-answer] no transcript to judge a poll answer for ${target} by (${sessionId ? "file unreadable" : "pane names no session"}); pressing it as before`);
    return screen;
  }
  let scan = scanTranscript(text);
  const sentAt = answerSentAt(delivery?.messageId);
  const askedAt = askSidecarAt(sessionId);
  const oldEnough = !!screen && sentAt !== undefined && sentAt < Date.now() - ANSWER_CLOCK_SKEW_MS;
  const unseen = () => (poll.tool_use_id ? !scan.seen.has(poll.tool_use_id) : oldEnough && !openedAt(waitingCall(scan, onQuestion(screen)), screen, askedAt));
  let waited = 0;
  for (; unseen() && waited < TRANSCRIPT_LAG_MS; waited += TRANSCRIPT_RETRY_MS) {
    await sleep(TRANSCRIPT_RETRY_MS);
    text = readTail(file!.path) ?? text;
    scan = scanTranscript(text);
  }
  // The menu was read before that wait, and a menu can change in two seconds: judge, and press, by what is on screen now.
  const now = waited && deps.readScreen ? await deps.readScreen().catch(() => screen) : screen;
  const late = judgeTmux(poll, scan, sentAt, now, askedAt);
  if (late) {
    deps.log(`[late-answer] refused a poll answer for ${target}: ${SENTENCE[late.reason]}`);
    throw late;
  }
  if (poll.tool_use_id) deps.onConfirmed?.();
  return now;
}
