// The pinned thread state: the agent's own standing answer to "where does this
// thread stand right now?", written with `cast state` and rendered pinned above
// the composer and truncated on the inbox card.
//
// Everything here is shared by the three layers that must agree on it: the CLI
// (which normalizes the text before sending it), the Convex mutation (which
// stores it), and the web (which renders it and shows how stale it is). PURE
// isomorphic data — no Node or DOM APIs.

/** Longest state we store. Past this the text stops being a glance and becomes
 * reading, which is what the transcript is for. The CLI truncates rather than
 * rejecting, so a long write still lands. */
export const THREAD_STATE_MAX_CHARS = 1200;

/** Messages written since the state was set, past which the UI stops presenting
 * it as current. The first step dims it, the second calls it stale. Counted in
 * transcript messages — tool calls included — so a single busy agent turn is a
 * few tens of them. The thresholds sit well above that: a state should survive
 * the turn that wrote it and a couple after, and only look doubtful once the
 * thread has genuinely run past it. */
export const THREAD_STATE_AGING_MSGS = 60;
export const THREAD_STATE_STALE_MSGS = 200;

/** Messages after which the agent's own reminder hook asks it to refresh the
 * state (once per stretch — `cast state` re-arms it). Sits well under the
 * aging step so a maintained state never reaches "doubtful" in the UI. The
 * hook counts user + assistant entries in the local transcript, the same unit
 * the UI's "N messages since" is measured in. */
export const THREAD_STATE_NUDGE_MSGS = 20;

/** Transcript messages after which a session that has NEVER declared a state
 * is asked ONCE, at Stop, to say who acts next (`cast state --status …`). A
 * quick exchange stays quiet; a thread this long is one the inbox will file,
 * and the agent's own declaration beats any classifier reading its prose. */
export const THREAD_STATE_RECRUIT_MSGS = 40;

/** Time is the weaker signal — a thread parked overnight on a CI run has not
 * changed, so the clock only takes over when the thread is quiet for long. */
export const THREAD_STATE_AGING_MS = 12 * 60 * 60 * 1000;
export const THREAD_STATE_STALE_MS = 48 * 60 * 60 * 1000;

export type ThreadStateFreshness = "fresh" | "aging" | "stale";

/** The declared state of the work, set by the agent alongside the text — the
 * agent's answer to "who acts next?": still moving, waiting on the human,
 * finished, or parked on a machine wake. Declared rather than parsed from the
 * prose — "Blocked: nothing" would defeat any keyword heuristic.
 *
 * "done" and "dormant" are SETTLE VERDICTS: when the turn that declared them
 * ends, the daemon settles the agent's status to the same word (instead of
 * plain idle), and the inbox files the session under Done / Dormant instead of
 * Needs You. The verdict covers exactly that one settle. */
export type ThreadStateStatus = "working" | "blocked" | "done" | "dormant";

/** Human label for each status, shared so the panel chip, the inbox card and
 * the CLI print the same words. */
export const THREAD_STATE_STATUS_LABEL: Record<ThreadStateStatus, string> = {
  working: "In progress",
  blocked: "Needs you",
  done: "Complete",
  dormant: "Sleeping",
};

/** Map loose spellings (CLI flag input, older rows) onto the enum. Returns null
 * for anything unrecognized so callers can reject or fall back explicitly. */
export function parseThreadStateStatus(input: string | null | undefined): ThreadStateStatus | null {
  const word = (input ?? "").trim().toLowerCase().replace(/[_\s]+/g, "-");
  if (["working", "in-progress", "progress", "wip", "active"].includes(word)) return "working";
  if (["blocked", "needs-input", "needs-you", "input", "waiting", "stuck"].includes(word)) return "blocked";
  if (["done", "complete", "completed", "finished", "delivered"].includes(word)) return "done";
  if (["dormant", "parked", "asleep", "sleeping", "waiting-on"].includes(word)) return "dormant";
  return null;
}

export interface ThreadStateFields {
  thread_state?: string | null;
  thread_state_at?: number | null;
  thread_state_msg_count?: number | null;
  thread_state_status?: string | null;
}

/**
 * Trim, collapse runs of blank lines, and cap the length. Returns "" for text
 * that is empty once trimmed — callers treat that as a clear.
 */
export function normalizeThreadState(input: string): string {
  const collapsed = collapseThreadState(input);
  if (collapsed.length <= THREAD_STATE_MAX_CHARS) return collapsed;
  return collapsed.slice(0, THREAD_STATE_MAX_CHARS - 1).trimEnd() + "…";
}

/**
 * True when the cap cut text a reader would see. The pin and the card render
 * the state without its json reports, and the report rides whole in
 * `thread_state_result`, so a long json block past the cap loses nothing; only
 * prose the cap dropped counts.
 */
export function threadStateProseCut(input: string): boolean {
  const collapsed = collapseThreadState(input);
  if (collapsed.length <= THREAD_STATE_MAX_CHARS) return false;
  const shown = withoutJsonBlocks(normalizeThreadState(input)).replace(/…$/, "").trim();
  return shown.length < withoutJsonBlocks(collapsed).trim().length;
}

function collapseThreadState(input: string): string {
  const lines = input.replace(/\r\n/g, "\n").split("\n").map((line) => line.trimEnd());
  // Drop the indentation the whole block shares — a heredoc written inside an
  // indented shell block carries it accidentally — while keeping the RELATIVE
  // indentation that makes nested bullets read as nested.
  const indents = lines
    .filter((line) => line.trim().length > 0)
    .map((line) => line.length - line.trimStart().length);
  const common = indents.length ? Math.min(...indents) : 0;
  const collapsed = lines
    .map((line) => line.slice(common))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return collapsed;
}

/**
 * The one line that stands in for the whole state on an inbox card. Takes the
 * first non-empty line that is not a markdown heading, drops a leading bullet, and drops a leading label
 * ("Status:", "Goal:") — on a card the label is noise, since the line IS the
 * status. The convention puts what the session is working on here unlabeled.
 */
export function threadStateHeadline(text: string): string {
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  // A markdown heading ("## Where it stands") titles the note rather than saying where it stands.
  const line = lines.find((l) => !/^#{1,6}\s/.test(l)) ?? lines[0];
  if (!line) return "";
  return line
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*•]\s*/, "")
    .replace(/^(Status|State|Goal):\s*/i, "")
    .trim();
}

/** One line of a state after its headline. `label` is the word before the
 * colon: `You`, `Done` or `Next` in the shape agents are asked to write, or
 * whatever an older note used (`Status`, `Blocked`, `Note`). Null when the
 * line carries none. */
export interface ThreadStateRow {
  label: string | null;
  text: string;
}

/** A label is one capitalized word, or one and a lowercase second ("Likely
 * cause"): short enough that a sentence with a colon in it stays a sentence. */
const ROW_LABEL = /^([A-Z][A-Za-z]{0,11}(?: [a-z]{1,11})?):\s+(\S.*)$/;

/**
 * The state as the panel lays it out: every line after the headline, one row
 * each. A workflow station's fenced json report is left out: it is for the
 * station's edges to route on, and it stays whole in `thread_state_result`.
 */
export function threadStateRows(text: string): ThreadStateRow[] {
  const lines = withoutJsonBlocks(text)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  return lines.slice(1).map((line) => {
    const m = line.replace(/^[-*•]\s*/, "").match(ROW_LABEL);
    return m ? { label: m[1], text: m[2].trim() } : { label: null, text: line };
  });
}

export function threadStateAskRow(rows: ThreadStateRow[]): ThreadStateRow | undefined {
  return rows.find((r) => r.label === "You" || r.label === "Blocked");
}

/**
 * The one line a card shows for the whole state: the ask when the state holds
 * one (`You:`, or an older note's `Blocked:`), else the headline. A `Status:`
 * line takes the slot only under a `Goal:` headline: elsewhere it is mostly
 * what already happened, and on a blocked card it used to push the ask out.
 */
export function threadStateCardLine(text: string, rows: ThreadStateRow[] = threadStateRows(text)): string {
  const ask = threadStateAskRow(rows);
  if (ask) {
    const { prose, command } = threadStateAskParts(ask.text);
    return (prose || command || "").replace(/`/g, "");
  }
  // A first line labeled `Goal:` names the work rather than where it stands;
  // on such a note the `Status:` line is the one that says that.
  const status = rows.find((r) => r.label === "Status");
  if (status && /^[-*•]?\s*Goal:/i.test(text.trimStart())) return status.text;
  return threadStateHeadline(text);
}

/** An ask split from the command that ends it ("paste it: `cmd`"): a card
 * shows the words, and the panel gives the command a line and a copy button. */
export function threadStateAskParts(text: string): { prose: string; command: string | null } {
  const m = text.match(/^(.*?)[\s:]*`([^`]+)`\s*$/);
  return m ? { prose: m[1], command: m[2] } : { prose: text, command: null };
}

/**
 * How much the thread has moved since the state was written. `messagesSince` is
 * null when we can't tell (an older row stored no count), which the UI renders
 * as "no counter" rather than "0" — claiming freshness we can't prove is the
 * one failure this whole feature cannot afford.
 */
export function threadStateFreshness(
  fields: ThreadStateFields,
  liveMessageCount: number,
  now: number,
): { freshness: ThreadStateFreshness; messagesSince: number | null; ageMs: number | null } {
  const writtenAt = fields.thread_state_at ?? null;
  const writtenCount = fields.thread_state_msg_count ?? null;
  const ageMs = writtenAt == null ? null : Math.max(0, now - writtenAt);
  const messagesSince =
    writtenCount == null ? null : Math.max(0, liveMessageCount - writtenCount);

  let freshness: ThreadStateFreshness = "fresh";
  if (messagesSince != null && messagesSince >= THREAD_STATE_STALE_MSGS) freshness = "stale";
  else if (ageMs != null && ageMs >= THREAD_STATE_STALE_MS) freshness = "stale";
  else if (messagesSince != null && messagesSince >= THREAD_STATE_AGING_MSGS) freshness = "aging";
  else if (ageMs != null && ageMs >= THREAD_STATE_AGING_MS) freshness = "aging";

  return { freshness, messagesSince, ageMs };
}

/** True when the row carries a usable pinned state. */
export function hasThreadState(fields: ThreadStateFields | null | undefined): boolean {
  return !!fields?.thread_state && fields.thread_state.trim().length > 0;
}

/** Longest result kept beside a state: a station's report, not a transcript. */
export const THREAD_STATE_RESULT_MAX_CHARS = 32_000;

/**
 * A state's fenced json block, whole: what a workflow station reports for its
 * edges to route on. The display text is capped at THREAD_STATE_MAX_CHARS and
 * a long report's block would be cut; this keeps it. The last block wins. Null
 * when there is none, it does not parse, or it is past the result cap.
 */
export function threadStateResult(text: string): string | null {
  const last = lastJsonBlock(text);
  return last && last.length <= THREAD_STATE_RESULT_MAX_CHARS ? last : null;
}

/**
 * The body of the last fenced json block in `text` that parses, or null.
 */
export function lastJsonBlock(text: string): string | null {
  const blocks = jsonBlocks(text);
  return blocks[blocks.length - 1]?.body ?? null;
}

/**
 * Each fenced json block whose body parses, from its opening fence to the end
 * of its closing one. A block closes at the first fence after which its body
 * parses: the json's own strings may hold fences (a markdown proposal), and a
 * report piped from a file without a final newline closes on the json's last
 * line. A block that no fence closes runs to the end of the text, as an
 * unclosed fence does in markdown.
 */
function jsonBlocks(text: string): { from: number; to: number; body: string }[] {
  const parses = (body: string) => {
    try {
      JSON.parse(body);
      return true;
    } catch {
      return false;
    }
  };
  const blocks: { from: number; to: number; body: string }[] = [];
  for (const open of text.matchAll(/```json[ \t]*\n/g)) {
    const from = open.index! + open[0].length;
    for (let at = text.indexOf("```", from); ; at = text.indexOf("```", at + 3)) {
      const body = text.slice(from, at === -1 ? undefined : at).trim();
      if (parses(body)) {
        blocks.push({ from: open.index!, to: at === -1 ? text.length : at + 3, body });
        break;
      }
      if (at === -1) break;
    }
  }
  return blocks;
}

/** The text with its json reports cut out, including one the display cap
 * truncated mid-block (it no longer parses, so it runs to the end). */
function withoutJsonBlocks(text: string): string {
  let out = "";
  let at = 0;
  for (const block of jsonBlocks(text)) {
    if (block.from < at) continue;
    out += text.slice(at, block.from);
    at = block.to;
  }
  return (out + text.slice(at)).replace(/```json[\s\S]*$/, "");
}

/** The patch a person's message makes: it answers the pin's declaration of
 * who acts next, so the four declaration fields go down together and no
 * writer can leave a status or a count behind without its text. A station's
 * report stays, with its time: it is its run's input, and a run that had not
 * read it yet would wait out its time limit for a report its hand already gave
 * (ct-74240, ct-61100). Used by the enqueue of a human's message and by the
 * web store's optimistic copy of that send. */
export function answeredThreadStateFields(): {
  thread_state: undefined;
  thread_state_at: undefined;
  thread_state_msg_count: undefined;
  thread_state_status: undefined;
} {
  return {
    thread_state: undefined,
    thread_state_at: undefined,
    thread_state_msg_count: undefined,
    thread_state_status: undefined,
  };
}

/** The patch that takes a pinned state down whole, its report included: the
 * session withdrawing what it said (`cast state clear`). */
export function clearedThreadStateFields(): ReturnType<typeof answeredThreadStateFields> & {
  thread_state_result: undefined;
  thread_state_result_at: undefined;
} {
  return { ...answeredThreadStateFields(), thread_state_result: undefined, thread_state_result_at: undefined };
}

/** A transcript row as the anchor resolver reads it. */
export interface ThreadStateAnchorMessage {
  _id: string;
  role?: string | null;
  timestamp?: number | null;
  content?: string | null;
}

/**
 * The agent message a blocked state's ask points into: the latest assistant
 * message with text that existed when the state was written, so "answer the 5
 * questions in the thread" can open the thread at those questions. The loaded
 * rows locate that moment by the written count when they hold the whole
 * thread, else by the state's timestamp; newer messages never move it. Null
 * when the state locates no moment (no count or no timestamp: written before
 * those fields) or no assistant message precedes it, and the caller opens the
 * conversation as it always has.
 */
export function threadStateAskAnchor(
  fields: ThreadStateFields | null | undefined,
  messages: readonly ThreadStateAnchorMessage[] | null | undefined,
  liveMessageCount: number,
): ThreadStateAnchorMessage | null {
  const count = fields?.thread_state_msg_count ?? null;
  const at = fields?.thread_state_at ?? null;
  if (count == null || at == null || !messages?.length) return null;
  const before = messages.length >= liveMessageCount
    ? messages.slice(0, count)
    : messages.filter((m) => m.timestamp != null && m.timestamp <= at);
  for (let i = before.length - 1; i >= 0; i--) {
    const m = before[i];
    if (m.role === "assistant" && m.content?.trim()) return m;
  }
  return null;
}
