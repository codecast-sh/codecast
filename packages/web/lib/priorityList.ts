// What /priorities draws (components/priorities), derived on read from the
// store's priority rows (their links and plans come from convex
// priorities.list), the history answer (typing per day) and the inbox's live
// session states. Nothing here is stored: each milestone's state, the ten
// days of typing.
import type { PriorityHistory, PriorityLinkedSession, PriorityPlanRef, PriorityRow, PrioritySessionState, PriorityStep } from "@codecast/shared/contracts/priorities";
import { isClosedSession, milestoneStateOf, orderByState, orderSessions, type LiveKind, type MilestoneState, type MilestoneStateKind } from "@codecast/shared/contracts/priorityDerive";
import { SESSION_STATUS, type SessionStatus } from "./sessionStatus";
import type { DrawnMark } from "../store/inboxMark";
import { milestoneLinksOf } from "./priorities";

export const LIST_DAYS = 10;
const DAY = 86_400_000;

/** "2026-11-25" for a timestamp, in the viewer's local calendar. */
export function localDayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** The last `n` local days, oldest first, today last. */
export function lastDays(n: number, now: number): string[] {
  const d = new Date(now);
  d.setHours(12, 0, 0, 0);
  return Array.from({ length: n }, (_, i) => localDayKey(d.getTime() - (n - 1 - i) * DAY));
}

/** A history series re-keyed onto `days`. */
export function alignCounts(history: PriorityHistory | undefined, days: readonly string[], counts: readonly number[] | undefined): number[] {
  if (!history || !counts) return days.map(() => 0);
  return days.map((d) => {
    const i = history.days.indexOf(d);
    return i === -1 ? 0 : counts[i] ?? 0;
  });
}

/** "just now", "12m", "3h", "2d". */
export function ago(ts: number, now: number): string {
  const m = Math.max(0, Math.round((now - ts) / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h}h` : `${Math.round(h / 24)}d`;
}

/**
 * Each mark the inbox draws, for a session that does not ask: its state among
 * a milestone's sessions (`state`: their order, whether closed) and the
 * milestone mark it makes (`kind`). Total over SessionStatus, so a new inbox
 * state is a compile error here, never a silent Idle. A needs-you glyph where
 * the inbox does not count it as needing the viewer waits on someone else:
 * sleeping. A stashed one counts toward no milestone (buildModels); a
 * dismissed row is closed.
 */
const OF_MARK: Record<SessionStatus, { state: PrioritySessionState; kind: LiveKind }> = {
  needs_you: { state: "dormant", kind: "dormant" },
  error: { state: "idle", kind: "error" },
  working: { state: "working", kind: "working" },
  starting: { state: "working", kind: "working" },
  shipping: { state: "idle", kind: "shipping" },
  done: { state: "idle", kind: "finished" },
  dormant: { state: "dormant", kind: "dormant" },
  idle: { state: "idle", kind: "idle" },
  stashed: { state: "idle", kind: "idle" },
  killed: { state: "killed", kind: "idle" },
};

/** A live session as its milestone reads it: an ask, else the inbox's mark, else (undrawn) the server's state. */
const kindOfSession = (s: SessionLine): LiveKind =>
  s.state === "needs_you" ? "needs_you" : s.mark ? OF_MARK[s.mark].kind : s.state === "working" || s.state === "dormant" ? s.state : "idle";

/** The session mark each quiet milestone state draws (both apps): a live session's is its inbox's own, so Shipping is its rocket. */
export const MILESTONE_MARK: Record<Exclude<MilestoneStateKind, "needs_you" | "start" | "none">, SessionStatus> = {
  error: "error", working: "working", shipping: "shipping", finished: "done", dormant: "dormant", idle: "idle", done: "done",
};

/**
 * A milestone's state mark in words (its tooltip, the legend): a session
 * state's is the inbox's word, except that an open milestone whose session
 * finished reads Finished, never Done, which is a milestone checked off.
 */
export const MILESTONE_STATE_WORD: Record<Exclude<MilestoneStateKind, "none">, string> = {
  needs_you: SESSION_STATUS.needs_you.word, start: "New session", done: "Done",
  error: SESSION_STATUS.error.word, working: SESSION_STATUS.working.word, shipping: SESSION_STATUS.shipping.word,
  finished: "Finished", dormant: SESSION_STATUS.dormant.word, idle: SESSION_STATUS.idle.word,
};

/**
 * A milestone reads Needs you exactly when one of its sessions sits where its
 * inbox counts it as needing you: Questions, Needs You, the viewer's
 * Decisions queue (on both inboxes), or a pinned card waiting on the viewer.
 * Otherwise it takes the most urgent of its live
 * sessions' drawn marks in the rail's order (error › working › shipping ›
 * done › sleeping › idle; OF_MARK): a done session's results wait to be
 * read, so it still counts as someone on it. A stashed session counts as
 * nobody on it: a milestone whose only live sessions are stashed offers a New
 * session to its owner. Rows always draw the inbox's own mark.
 *
 * Needs you outranks done. A done milestone with a session the inbox counts
 * as needing you reads Needs you until the ask is answered. Any milestone that
 * reads Needs you, whatever its tier and whether done, sits with the open
 * milestones and is never folded. DONE n counts what its fold holds, so a done
 * milestone that asks leaves it; POLISH x/y is a progress count over every
 * polish milestone (x the done ones), asking or not. A section head whose fold
 * is empty is hidden.
 *
 * `live` answers what the inbox draws (hooks/usePriorityModels liveMarkOf
 * over store/inboxMark inboxMarkOf), or undefined when it draws nothing: then
 * the server's state stands. The viewer's own needs_you there reads idle
 * (nothing asks them through a session their inbox does not draw, and it is
 * not asleep either); a teammate's stays needs_you, their own ask, so their
 * milestone reads as the viewer's would. A session riding its role's lead opens at the
 * lead (`target`), where the answer is.
 */
const lineOf = (s: PriorityLinkedSession, live: (conversationId: string) => DrawnMark | undefined): SessionLine => {
  const drawn = live(s.conversation_id);
  // A teammate's session the inbox draws asking is their own ask (it does not ask the viewer): their milestone still reads Needs you.
  const asks = drawn && (drawn.asks || (s.mine === false && drawn.mark === "needs_you"));
  if (drawn) return { ...s, state: asks ? "needs_you" : OF_MARK[drawn.mark].state, mark: drawn.mark, target: drawn.target, href: `/conversation/${drawn.target}` };
  // Undrawn: the viewer's own needs_you is idle; a teammate's is their own ask, and their milestone reads it as yours would.
  return { ...s, state: s.state === "needs_you" && s.mine !== false ? "idle" : s.state, target: s.conversation_id, href: `/conversation/${s.conversation_id}` };
};

/**
 * A linked session as the list draws it: its state in the milestone
 * vocabulary, the mark its inbox draws when it draws one (its row shows that
 * mark), and the conversation it opens (`target`: its own, or the lead it
 * rides, where the answer is; `href` is web's route to it).
 */
export type SessionLine = PriorityLinkedSession & {
  target: string;
  href: string;
  mark?: SessionStatus;
  /** Closed, and its work reached main: the priority's own page knows it (show's shipped_sessions); the list never asks. */
  shipped?: true;
};

/** The mark a session's row draws (both apps): its inbox's mark (Done's check, the stash tray, an error), else its own state's. */
export const sessionRowMark = (s: Pick<SessionLine, "mark" | "state">): SessionStatus => s.mark ?? s.state;

/**
 * The mark a session's row draws on a milestone: its own (sessionRowMark),
 * except that a settled one (Done or Closed) whose work reached main (its
 * `shipped`) draws done, so shipped work never reads as merely closed.
 */
export function sessionRowStatus(s: Pick<SessionLine, "mark" | "state" | "shipped">): { mark: SessionStatus; shipped: boolean } {
  const mark = sessionRowMark(s);
  const shipped = !!s.shipped && (mark === "done" || mark === "killed");
  return { mark: shipped ? "done" : mark, shipped };
}

/** A session as its row draws it on a milestone (both apps). */
export type SessionRow = { s: SessionLine; mark: SessionStatus; shipped: boolean };

/**
 * A milestone's sessions as rows (both apps): the live ones in the sidebar's
 * order (needs you, working, sleeping, idle, then the most recent), then the
 * closed ones, the shipped before the rest, each keeping that order. The list
 * folds the closed ones; the priority's own page lists them after the live.
 */
export function sessionRows(sessions: readonly SessionLine[]): { live: SessionRow[]; closed: SessionRow[] } {
  const rows = orderByState(sessions).map((s) => ({ s, ...sessionRowStatus(s) }));
  return {
    live: rows.filter((r) => !isClosedSession(r.s)),
    closed: rows.filter((r) => isClosedSession(r.s)).sort((a, b) => Number(!a.shipped) - Number(!b.shipped)),
  };
}

const PAGE_ORDER: Record<MilestoneStateKind, number> = { needs_you: 0, error: 1, working: 2, shipping: 3, finished: 4, dormant: 5, idle: 6, start: 7, none: 8, done: 9 };

/** The priority's own page (both apps): every milestone in one list by state, needs you first and done last, critical before polish within one, then the pass's order. */
export const milestonesByState = (list: readonly MilestoneModel[]): MilestoneModel[] =>
  [...list].sort((a, b) => PAGE_ORDER[a.state.kind] - PAGE_ORDER[b.state.kind] || Number(a.tier === "polish") - Number(b.tier === "polish"));

export type MilestoneModel = {
  key: string;
  tier: PriorityStep["tier"];
  done: boolean;
  step: PriorityStep;
  /** Its state mark (shared/contracts/priorityDerive milestoneStateOf). */
  state: MilestoneState<SessionLine>;
  /** Best first (orderSessions). */
  sessions: SessionLine[];
  /** Linked sessions the row did not carry. */
  more: number;
  /** Still open, every task it names done (the server's looks_done). */
  looksDone: boolean;
  /** A correction on it waits for the next pass. */
  correctionPending: boolean;
  plan: PriorityPlanRef | null;
  partOf: PriorityPlanRef[];
  tasks: string[];
  /** "owner/repo#N" refs. */
  prs: string[];
};

export type PriorityModel = {
  row: PriorityRow;
  milestones: MilestoneModel[];
  plan: PriorityPlanRef | null;
  /** Messages typed into it per shown day. */
  counts: number[];
};

/**
 * Every priority's model. `live` answers what its inbox draws for a session
 * (by conversation id); the server's state stands for the rest.
 */
export function buildModels(
  rows: readonly PriorityRow[],
  history: PriorityHistory | undefined,
  live: (conversationId: string) => DrawnMark | undefined,
  days: readonly string[],
): PriorityModel[] {
  const lanes = new Map((history?.lanes ?? []).map((l) => [l.short_id ?? l.key, l]));
  return rows.map((row) => {
    const links = new Map(milestoneLinksOf(row).map((l) => [l.key, l]));
    // A priority's own page lays show's answer on (lib/priorityDetail PriorityView); a list row has none.
    const shipped = new Set((row as { shipped_sessions?: readonly string[] }).shipped_sessions ?? []);
    // Anyone who reads a priority still in play may start on it (the server links the session to its milestone).
    const canStart = row.status === "active";
    // Reads never return a dropped milestone; a row cached before that rule is held to it here.
    const milestones = row.steps.filter((step) => !step.dropped).map((step): MilestoneModel => {
      const l = links.get(step.key);
      const sessions = orderSessions((l?.sessions ?? []).map((s) => {
        const line = lineOf(s, live);
        return shipped.has(s.conversation_id) ? { ...line, shipped: true as const } : line;
      }));
      return {
        key: step.key,
        tier: step.tier,
        done: step.done,
        step,
        // A stashed session is set aside: nobody is on the milestone through it.
        state: milestoneStateOf({ done: step.done, sessions: sessions.filter((x) => x.mark !== "stashed") }, { canStart, kindOf: kindOfSession }),
        sessions,
        more: l?.sessions_more ?? 0,
        looksDone: !!l?.looks_done && !step.done,
        correctionPending: !!l?.correction_pending,
        plan: l?.plan ?? null,
        partOf: l?.part_of ?? [],
        tasks: step.refs.filter((r) => r.kind === "task").map((r) => r.id),
        prs: step.refs.filter((r) => r.kind === "pr").map((r) => r.id),
      };
    });
    return { row, milestones, plan: row.plan ?? null, counts: alignCounts(history, days, lanes.get(row.short_id)?.counts) };
  });
}

// ── Layout ───────────────────────────────────────────────────────────────

export type ListLayout = "phone" | "wide";

/**
 * Under a coarse pointer (a phone, Daylight), a press area at least 44px each
 * way centred on a small control, drawn as its ::after: the look is the same
 * at every pointer. The control is the area's containing block, and nothing
 * between it and its line may clip it.
 */
export const TOUCH_AREA = "relative [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-[min(0px,calc(50%-22px))] [@media(pointer:coarse)]:after:bottom-[min(0px,calc(50%-22px))] [@media(pointer:coarse)]:after:left-[min(0px,calc(50%-22px))] [@media(pointer:coarse)]:after:right-[min(0px,calc(50%-22px))] [@media(pointer:coarse)]:after:content-['']";

/** A button 44px tall under a coarse pointer, its look kept on a mouse (the Modern style sizes buttons itself, so it is named too). */
export const COARSE_TALL = "[@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:modern:h-11";

/**
 * The desktop grid for a list at least 520px wide, or on a touch screen at
 * least 900px wide (Daylight, 947), however narrow its sidebars leave the
 * list; a phone-sized list (~370px at 402) folds into the phone layout.
 */
const WIDE_MIN_LIST_WIDTH = 520;
export const TABLET_QUERY = "(pointer: coarse) and (min-width: 900px)";
export const layoutForWidth = (width: number, tablet = false): ListLayout => (tablet || width >= WIDE_MIN_LIST_WIDTH ? "wide" : "phone");

/** A list row's day strip gives way to its title as the list narrows: a day N days old hides at (16 + N)rem and below, so the oldest go first and none show at 16rem. */
const ROW_DAY_HIDE = [
  "[@container(max-width:16rem)]:hidden", "[@container(max-width:17rem)]:hidden", "[@container(max-width:18rem)]:hidden", "[@container(max-width:19rem)]:hidden",
  "[@container(max-width:20rem)]:hidden", "[@container(max-width:21rem)]:hidden", "[@container(max-width:22rem)]:hidden", "[@container(max-width:23rem)]:hidden",
  "[@container(max-width:24rem)]:hidden", "[@container(max-width:25rem)]:hidden",
];

/** The class that hides a day `age` days back; the row strips and the day columns under the list share it, so they drop the same days. */
export const rowDayHide = (age: number) => ROW_DAY_HIDE[Math.min(Math.max(age, 0), ROW_DAY_HIDE.length - 1)];

/**
 * The list's columns, shared by every row and heading so they line up: the
 * rank column (ranks, faces and workspace icons, centred in it), then the
 * text edge every heading and priority title starts at. A milestone's state
 * mark sits in the box column just after the text edge.
 */
export const RANK_COLUMN = { wide: "grid grid-cols-[20px_minmax(0,1fr)] gap-x-2", phone: "grid grid-cols-[16px_minmax(0,1fr)] gap-x-2" } as const;
/** The text edge as a left padding: the rank column and its gap. */
export const TEXT_EDGE = { wide: "pl-[28px]", phone: "pl-[24px]" } as const;
/** The title edge in Workspace grouping, past the face column (24px) and its gap: where its rows' titles start. */
export const FACE_TEXT_EDGE = { wide: "pl-[60px]", phone: "pl-[56px]" } as const;

/** A deploy a milestone reached, as its row draws it (Connected, with components/priorities/parts DeployMark). */
export type DeployInfo = { id: string; short_id: string; target: string; status: string; at: number };
