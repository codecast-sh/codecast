// One reading of the pinned thread state for every surface that shows it: the
// panel above the composer, the inbox card, the fleet tile, the mobile row. The
// wording of "how old is this, and how far has the thread moved since" is decided
// here once, so no two surfaces can disagree about whether a state still counts
// as current — and a state the thread has run far past reads as absent
// everywhere: a pinned line hundreds of messages behind is worse than no line,
// so it is hidden rather than shown dimmed. Age alone only dims it
// (threadStateFreshness). It comes back the moment the agent
// rewrites it (`cast state` resets the counters); the CLI still prints it.

import {
  doneClaimRefuted,
  hasThreadState,
  threadStateFreshness,
  threadStateHeadline,
  threadStateCardLine,
  threadStateAskRow,
  threadStateRows,
  threadStateShown,
  parseThreadStateStatus,
  THREAD_STATE_AGING_MSGS,
  THREAD_STATE_STATUS_LABEL,
  type ThreadStateFields,
  type ThreadStateFreshness,
  type ThreadStateRow,
  type ThreadStateStatus,
  type WorkState,
} from "@codecast/shared/contracts";
import { SETTLE_NEED_WORD, type SettleAsk } from "@codecast/shared/contracts/settleAsk";

/** The declared status a placement amounts to: what the inbox section a row
 *  files under says about who acts next. `idle` and `new` rows claim nothing. */
export function declaredOfWorkState(state: WorkState | null | undefined): ThreadStateStatus | null {
  switch (state) {
    case "needs_input": return "blocked";
    case "working": return "working";
    case "done": return "done";
    case "dormant": return "dormant";
    default: return null;
  }
}

/** The status a row's placement shows: its bucket where the bucket is a
 *  status section (a wait an agent owner answers files under Working; an open
 *  ask under Questions, which waits on the person), else its work state (a
 *  pinned or new row draws no section of its own). */
export function declaredOfPlacement(placement: { bucket: string; state: WorkState }): ThreadStateStatus | null {
  switch (placement.bucket) {
    case "questions": return "blocked";
    case "snoozed": return "dormant";
    case "needs_input": case "working": case "done": case "dormant": return declaredOfWorkState(placement.bucket);
    default: return declaredOfWorkState(placement.state);
  }
}

/** The declared status, unless the placement files the row elsewhere. */
function declaredStatusShown(declared: ThreadStateStatus | null, placed: ThreadStateStatus | null | undefined): ThreadStateStatus | null {
  if (placed === undefined || declared === placed) return declared;
  return null;
}

export interface ThreadStateView {
  /** Full text, as the agent wrote it. */
  text: string;
  /** First line: where the work stands. */
  headline: string;
  /** The lines after the headline, as the panel lays them out. */
  rows: ThreadStateRow[];
  /** The ask (`You:`, or an older `Blocked:` line) when there is one, else the
   * headline. The inbox card's one slot. */
  cardLine: string;
  /** Declared status, null on rows written before it existed, and null when the
   * caller passed the row's placement and it files the row elsewhere: the inbox
   * owns who acts next, so no surface may show a pin's claim it overrules (a
   * "Dormant" chip under Needs You, jx75e8s). */
  status: ThreadStateStatus | null;
  /** Never "stale" — a stale state is not viewable (the function returns null). */
  freshness: Exclude<ThreadStateFreshness, "stale">;
  /** "4m" / "2h" / "3d", or null when the row predates the timestamp. */
  age: string | null;
  messagesSince: number | null;
  /** "4m ago · 12 messages since". */
  provenance: string;
  /** The panel header's age: "4m", and "4h · 64 new messages" once the thread
   * has run far enough past the state to age it. A state aged by the clock
   * alone shows just its age: the few messages since are its own sign-off. */
  stamp: string;
}

/** Pin colour by freshness, shared by every one-line surface (inbox card,
 * compact subagent row, mobile row) so they can't drift apart. */
export const THREAD_STATE_PIN_CLASS: Record<ThreadStateView["freshness"], string> = {
  fresh: "text-sol-cyan/70",
  aging: "text-sol-yellow/70",
};

/** Everything a surface needs to mark a status: the chip on the panel, the dot
 * on the card, the tint on the row, and `color`, the same hue as a --sol token
 * for surfaces that paint with inline styles (the org cards). One table so
 * none of them can disagree on what color "blocked" is. Amber deliberately matches the needs-input bucket's
 * accent — both mean "ball in the human's court". */
export const THREAD_STATE_STATUS_META: Record<
  ThreadStateStatus,
  { label: string; color: string; dot: string; chip: string; bar: string; row: string }
> = {
  // Working green, done teal — the same colors as their inbox section headers,
  // so a chip and the bucket it files under can't disagree. Green also matches
  // the liveness pulse ("running right now").
  working: {
    label: THREAD_STATE_STATUS_LABEL.working,
    color: "var(--sol-green)",
    dot: "text-sol-green/80",
    chip: "bg-sol-green/10 text-sol-green/90 border-sol-green/30",
    bar: "border-l-sol-green/70",
    row: "",
  },
  blocked: {
    label: THREAD_STATE_STATUS_LABEL.blocked,
    color: "var(--sol-yellow)",
    dot: "text-sol-yellow/90",
    chip: "bg-sol-yellow/10 text-sol-yellow border-sol-yellow/30",
    bar: "border-l-sol-yellow/80",
    row: "border-l-2 border-l-sol-yellow/50 bg-sol-yellow/[0.04]",
  },
  done: {
    label: THREAD_STATE_STATUS_LABEL.done,
    color: "var(--sol-cyan)",
    dot: "text-sol-cyan/90",
    chip: "bg-sol-cyan/10 text-sol-cyan border-sol-cyan/30",
    bar: "border-l-sol-cyan/70",
    row: "border-l-2 border-l-sol-cyan/45 bg-sol-cyan/[0.03]",
  },
  // Blue matches the Dormant section: parked on a machine wake, nothing for
  // the human until it lands.
  dormant: {
    label: THREAD_STATE_STATUS_LABEL.dormant,
    color: "var(--sol-blue)",
    dot: "text-sol-blue/80",
    chip: "bg-sol-blue/10 text-sol-blue/90 border-sol-blue/30",
    bar: "border-l-sol-blue/60",
    row: "border-l-2 border-l-sol-blue/40 bg-sol-blue/[0.03]",
  },
};

/** The compact age as a phrase: "4m ago", and "just now" on its own (never "just now ago"). */
export const agoOf = (ms: number): string => { const age = compactAge(ms); return age === "just now" ? age : `${age} ago`; };

/** How long a wait has run, as the lines that name one say it: "for 5h", and "just now" under a minute. */
export const waitedFor = (since: number, now: number): string => { const age = compactAge(now - since); return age === "just now" ? age : `for ${age}`; };

/** "4m" / "2h" / "3d" — the compact age used across the inbox chrome. */
export function compactAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * Returns null when the row carries no state — or carries one the thread has
 * run past (stale) — so callers can render the panel or the card line with a
 * single truthy check and never show an old claim.
 */
// A done pin the settle classifier overruled (shared doneClaimRefuted): the
// final words ask, offer or hand the person an item, so the row files under
// Needs You, where the pin's line would say the work is delivered. The card
// line is then the classifier's: the action it reads as theirs.
type VerdictFields = { settle_verdict?: string | null; settle_ask?: SettleAsk | null; idle_summary?: string | null };
function overruledDoneLine(f: ThreadStateFields & VerdictFields): string | null {
  if (f.thread_state_status !== "done" || !doneClaimRefuted({ settleVerdict: f.settle_verdict })) return null;
  // A row settled before the ask had its own field holds only the summary.
  return (f.settle_ask?.text ?? f.idle_summary)?.trim() || null;
}

/** The word for what a session filed under Needs You needs, said before the
 *  ask on every card: "Decision", "Question", "Access", "Your step". */
export function sessionNeedWord(row: { settle_ask?: SettleAsk | null }): string | null {
  return row.settle_ask?.need ? SETTLE_NEED_WORD[row.settle_ask.need] : null;
}

export function threadStateView(
  fields: (ThreadStateFields & VerdictFields) | null | undefined,
  liveMessageCount: number,
  now: number,
  /** Where the inbox files the row (declaredOfWorkState of its placement, or
   *  the section it is drawn in). Omitted: the declared status stands. */
  placed?: ThreadStateStatus | null,
): ThreadStateView | null {
  // Whether it draws at all is threadStateShown's call: the session header
  // reads the same rule to know the priority line under it shows. The one
  // exception is a block nobody answered (a person's message takes the pin
  // down) on a row filed under Needs You: its ask is why the row is there,
  // however many machine turns ran since.
  const standingAsk = placed === "blocked" && fields?.thread_state_status === "blocked" && hasThreadState(fields);
  if (!standingAsk && !threadStateShown(fields, liveMessageCount)) return null;
  const text = fields!.thread_state!.trim();

  const { freshness, messagesSince, ageMs } = threadStateFreshness(fields!, liveMessageCount, now);
  const age = ageMs == null ? null : agoOf(ageMs);

  const parts: string[] = [];
  if (age) parts.push(age);
  if (messagesSince != null && messagesSince > 0) {
    parts.push(messagesSince === 1 ? "1 message since" : `${messagesSince} messages since`);
  }
  const rows = threadStateRows(text);
  const stamp: string[] = ageMs == null ? [] : [compactAge(ageMs)];
  if (messagesSince != null && messagesSince >= THREAD_STATE_AGING_MSGS) {
    stamp.push(`${messagesSince} new messages`);
  }

  return {
    text,
    headline: threadStateHeadline(text),
    rows,
    // Under Needs You the line is the ask: the pin's own, else the one the
    // classifier read in the final message.
    cardLine: overruledDoneLine(fields!)
      ?? (placed === "blocked" && !threadStateAskRow(rows) ? fields!.settle_ask?.text.trim() : null)
      ?? threadStateCardLine(text, rows),
    status: declaredStatusShown(parseThreadStateStatus(fields?.thread_state_status), placed),
    // Only a standing ask gets here stale: drawn, and dimmed for its age.
    freshness: freshness === "stale" ? "aging" : freshness,
    age,
    messagesSince,
    provenance: parts.join(" · "),
    stamp: stamp.join(" · "),
  };
}

/**
 * Every ask in the state, one item each. An agent writes one `You:` line per
 * ask; older notes run a list together in one line with semicolons. Two or more
 * semicolons make a list; a single one is punctuation inside an ask.
 */
export function threadStateAskItems(rows: ThreadStateRow[]): string[] {
  return rows
    .filter((r) => r.label === "You" || r.label === "Blocked")
    .flatMap((r) => {
      const parts = r.text.includes("`") ? [] : r.text.split(/;\s+/).map((p) => p.trim()).filter(Boolean);
      if (parts.length <= 2) return [r.text];
      // Cut out of a sentence, each part stands as a line of its own.
      return parts.map((p) => p.replace(/^[a-z]+(?=\s)/, (w) => w[0].toUpperCase() + w.slice(1)).replace(/(?<!\.)\.$/, ""));
    });
}
