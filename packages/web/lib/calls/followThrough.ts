// What came of each call: its asks (the summary's action items and the tasks
// pulled from it), and for each one who picked it up and where it stands.
// Pure, over store rows, so the calls page derives it at render and a task
// moving anywhere moves its row here at once. Each ask carries the priorities
// that took it up, and a call lists first the asks on someone's list; a call
// names the people whose priorities pass is still reading it.

import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import { firstName } from "../../components/calls/speakers";
import { statusOf } from "../priorityFilters";

export type FollowStage = "unfiled" | "guessed" | "filed" | "working" | "deciding" | "review" | "done" | "dropped";

/** Left to right, the way an ask travels. */
export const FOLLOW_STAGES: FollowStage[] = ["unfiled", "guessed", "filed", "working", "deciding", "review", "done"];

<<<<<<< HEAD
/** What the board reads off a priority (shared/contracts PriorityRow); mine, counts and snoozed_until say why one holds no rank (statusOf). */
export type CallPriorityRow = Pick<PriorityRow, "_id" | "short_id" | "title" | "status" | "rank" | "user_id" | "owner" | "steps" | "call_items" | "mine" | "counts" | "snoozed_until">;
=======
/** What the board reads off a priority (shared/contracts PriorityRow). */
export type CallPriorityRow = Pick<PriorityRow, "_id" | "short_id" | "title" | "status" | "rank" | "user_id" | "owner" | "items" | "call_items">;

/** A call's asks that serve one priority, or (priority null) the ones no priority took up. */
export type FollowGroup = { priority: CallPriorityRow | null; items: FollowItem[] };
>>>>>>> 1a2a38660 (Draw priorities as flat item lists and drop milestones from web)

export type FollowItem = {
  key: string;
  title: string;
  /** Who the summary asked it of ("Samvit: ..."), when it said. */
  askedOf?: string;
  task?: any;
  /** The action item as the summary wrote it, for an ask no task names. */
  raw?: string;
  /** For an ask no task names word for word: the task whose title reads most
   *  like it, shown as a guess and never counted as filing it. */
  guess?: any;
  /** Sessions working the task, newest first, the one that filed it left out. */
  sessions: string[];
  decisions: any[];
  stage: FollowStage;
  /** The priorities that took it up (best ranked first): ones that cite it, or whose milestones name its task. */
  priorities: CallPriorityRow[];
};

export type FollowCall = {
  call: any;
  items: FollowItem[];
  sweepDocs: any[];
  counts: Record<FollowStage, number>;
  /** The people on the call whose priorities pass has not read it yet. */
  allocating: string[];
};

/** Whose an ask is and where it stands on their list: `priority` is the best-ranked priority that took it up (its
 *  owner is the owner shown, since it is on their list), `others` each other person's best one, and with no
 *  priority the owner is its task's assignee, else whom the summary asked it of. */
export type FollowStanding = { owner?: string; priority: CallPriorityRow | null; others: CallPriorityRow[] };

const STOP = new Set(
  "the and for with that this from into about what when then them they their have will should would could make take each look check start keep after before also just like more some than over onto your ours".split(" "),
);

const words = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !STOP.has(w)),
  );

/** Normalized title, so an action item finds the task made from it word for word. */
export const itemKey = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ").replace(/[.]+$/, "");

function overlap(item: string, title: string): number {
  const a = words(item);
  const b = words(title);
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  // Two shared words say little ("Ship the mobile build" and "Fix the mobile
  // build signing" share two): a match needs three, and most of the shorter.
  return shared >= 3 ? shared / Math.min(a.size, b.size) : 0;
}

/** The task made from a call's action item: the same title, word for word
 *  (with or without the "Name:" prefix). The only rule that counts an ask as
 *  filed, on the call page and the board alike. */
export function taskForItem<T extends { title?: string }>(item: string, tasks: T[]): T | undefined {
  const keys = [itemKey(item), itemKey(splitAsk(item).text)];
  return tasks.find((t) => keys.includes(itemKey(t.title ?? "")));
}

/** The task whose title reads most like an action item the listener may have
 *  reworded: three shared content words and most of the shorter. A guess for a
 *  person to confirm, since one common extra word can carry it. */
export function likelyTaskForItem<T extends { title?: string }>(item: string, tasks: T[]): T | undefined {
  const text = splitAsk(item).text;
  let best: T | undefined;
  let bestScore = 0.6;
  for (const t of tasks) {
    const score = overlap(text, t.title ?? "");
    if (score >= bestScore) [best, bestScore] = [t, score];
  }
  return best;
}

/** "Samvit: look into X" → { who: "Samvit", text: "look into X" }, when the
 *  prefix names someone on the call; "Note: ..." stays whole. With no names
 *  given, any short capitalized prefix counts. */
export function splitAsk(item: string, names?: string[]): { who?: string; text: string } {
  const m = /^([A-Z][\w.' -]{0,40}?):\s+(.+)$/.exec(item.trim());
  if (!m) return { text: item.trim() };
  const who = m[1].trim();
  const known = (n: string) => n.toLowerCase() === who.toLowerCase() || n.split(/\s+/)[0]?.toLowerCase() === who.toLowerCase();
  if (names && !names.some(known)) return { text: item.trim() };
  return { who, text: m[2].trim() };
}

function taskStage(task: any, sessions: string[], decisions: any[]): FollowStage {
  if (task.status === "done") return "done";
  if (task.status === "dropped") return "dropped";
  if (decisions.some((d) => d.status === "pending")) return "deciding";
  if (task.status === "in_review") return "review";
  if (task.status === "in_progress" || sessions.length > 0) return "working";
  return "filed";
}

const RANKED_LAST = Number.MAX_SAFE_INTEGER;
/** Active ones by their owner's rank, then the rest (done, quiet, set aside) by title. */
const byRank = (a: CallPriorityRow, b: CallPriorityRow) => (a.rank ?? RANKED_LAST) - (b.rank ?? RANKED_LAST) || a.title.localeCompare(b.title);

/** It links the task, or a session that stands for it. */
const namesTask = (p: CallPriorityRow, shortId: string | undefined) =>
  !!shortId && (p.items ?? []).some((it) => (it.kind === "task" && it.short_id === shortId) || (it.kind === "session" && it.task === shortId));

/** The call items a priority cites from this call. */
const citedFrom = (p: CallPriorityRow, callId: string) => (p.call_items ?? []).filter((c) => c.call === callId).map((c) => c.item);

/** Whether a priority took up one ask of a call: it cites the ask's words (or the words its task was filed from), or it links its task. */
export function tookUp(p: CallPriorityRow, callId: string, item: Pick<FollowItem, "raw" | "task">): boolean {
  if (namesTask(p, item.task?.short_id)) return true;
  return citedFrom(p, callId).some((cited) => (item.raw ? itemKey(cited) === itemKey(item.raw) : !!item.task && !!taskForItem(cited, [item.task])));
}

/** When a call's summary landed: what a person's priorities pass must read past before the call is on their list. */
export const summaryLanded = (call: any): number | null => (call.summary_status === "done" ? call.summary_at ?? call.ended_at ?? null : null);

/**
 * Whether a person's list is still taking in the call: its summary is still
 * being written, or it landed past how far their pass has read (`readTo`, by
 * user id; nobody absent from it has a pass here). A summary with nothing in
 * it gives the pass nothing to read.
 */
export function stillAllocating(call: any, userId: string, readTo: Record<string, number>): boolean {
  const cursor = readTo[userId];
  if (cursor === undefined) return false;
  if (call.summary_status === "pending") return true;
  const landed = summaryLanded(call);
  return landed !== null && landed > cursor && !!(call.summary?.trim() || call.action_items?.length);
}

/** One ask's standing (FollowStanding). */
export function standingOf(item: Pick<FollowItem, "priorities" | "task" | "askedOf">): FollowStanding {
  // item.priorities is best ranked first, so each owner's first is their best.
  const best = new Map<string, CallPriorityRow>();
  for (const p of item.priorities) if (!best.has(String(p.user_id))) best.set(String(p.user_id), p);
  const [priority = null, ...others] = best.values();
  return { owner: priority?.owner ?? item.task?.assignee_info?.name ?? item.askedOf, priority, others };
}

/** Why a priority holds no rank, by statusOf: an active one with no rank is snoozed (sleeping), or completed by its work. */
const STATUS_WORDS: Record<string, string> = { completed: "done", quiet: "idle", set_aside: "stashed", active: "sleeping" };
const statusWord = (p: CallPriorityRow) => {
  const s = statusOf(p) ?? p.status;
  return STATUS_WORDS[s] ?? s;
};

/** Where a priority stands on its owner's list, as its chip says it: "#2", or why it holds no rank ("· done"). */
export const placeOf = (p: CallPriorityRow) => (p.rank != null ? `#${p.rank}` : `· ${statusWord(p)}`);

/** The chip spelled out, for its label and the "+N" tooltip: "Samvit's priority #2: Evals", "Ashot's done priority: Ads". */
export const placeLine = (p: CallPriorityRow) =>
  p.rank != null ? `${firstName(p.owner)}'s priority #${p.rank}: ${p.title}` : `${firstName(p.owner)}'s ${statusWord(p)} priority: ${p.title}`;

/** A call's asks with the ones on someone's active list first, best rank first (ranks on two people's lists tie by
 *  the call's order); every other ask keeps the call's order. A call folds after a few asks, so this keeps what
 *  someone ranked in sight. */
export function rankedFirst(items: FollowItem[]): FollowItem[] {
  const rank = (it: FollowItem) => it.priorities[0]?.rank ?? RANKED_LAST;
  return items.map((it, n) => ({ it, n })).sort((a, b) => rank(a.it) - rank(b.it) || a.n - b.n).map((x) => x.it);
}

/** The sweep docs' titles name the calls they read: "cl-176 to cl-180",
 *  "cl-172 and cl-173", "cl-171, plus cl-170". */
export function sweepCallNumbers(title: string): number[] {
  if (!/call ideas sweep/i.test(title)) return [];
  const out = new Set<number>();
  for (const m of title.matchAll(/cl-(\d+)\s+to\s+cl-(\d+)/gi)) {
    const [from, to] = [Number(m[1]), Number(m[2])];
    // A sweep reads a few days of calls; a wider span is a typo, not a range.
    if (to - from > 50) continue;
    for (let n = from; n <= to; n++) out.add(n);
  }
  for (const m of title.matchAll(/cl-(\d+)/gi)) out.add(Number(m[1]));
  return [...out];
}

export function buildFollowThrough(
  calls: any[],
  tasks: any[],
  decisions: any[],
  docs: any[],
  priorities: CallPriorityRow[] = [],
  readTo: Record<string, number> = {},
): FollowCall[] {
  const live = priorities.filter((p) => p.status !== "merged");
  const tasksByCall = new Map<string, any[]>();
  for (const t of tasks) {
    if (!t.from_call) continue;
    const list = tasksByCall.get(t.from_call) ?? [];
    list.push(t);
    tasksByCall.set(t.from_call, list);
  }
  const decisionsByTask = new Map<string, any[]>();
  for (const d of decisions) {
    if (!d.task_id || d.status === "withdrawn") continue;
    const list = decisionsByTask.get(String(d.task_id)) ?? [];
    list.push(d);
    decisionsByTask.set(String(d.task_id), list);
  }
  const docsByCall = new Map<number, any[]>();
  for (const d of docs) {
    for (const n of sweepCallNumbers(d.title ?? "")) {
      const list = docsByCall.get(n) ?? [];
      list.push(d);
      docsByCall.set(n, list);
    }
  }

  return calls.map((call) => {
    const callTasks = (tasksByCall.get(String(call._id)) ?? []).sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0));
    const items: FollowItem[] = callTasks.map((task) => {
      const filer = task.created_from_conversation ? String(task.created_from_conversation) : null;
      const sessions = [...(task.conversation_ids ?? [])].map(String).filter((id) => id !== filer).reverse();
      const decs = (decisionsByTask.get(String(task._id)) ?? []).sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
      return { key: String(task._id), title: task.title, task, sessions, decisions: decs, stage: taskStage(task, sessions, decs), priorities: [] as CallPriorityRow[] };
    });
    // A summary's action item no task took up is an ask nobody filed.
    const names = (call.participants ?? []).map((p: any) => String(p.name ?? ""));
    for (const raw of call.action_items ?? []) {
      if (taskForItem(raw, callTasks)) continue;
      const { who, text } = splitAsk(raw, names);
      const guess = likelyTaskForItem(raw, callTasks);
      items.push({ key: `ask:${raw}`, raw, title: text, askedOf: who, guess, sessions: [], decisions: [], stage: guess ? "guessed" : "unfiled", priorities: [] });
    }
    const callId = String(call._id);
    for (const it of items) it.priorities = live.filter((p) => tookUp(p, callId, it)).sort(byRank);
    const counts = Object.fromEntries([...FOLLOW_STAGES, "dropped"].map((s) => [s, 0])) as Record<FollowStage, number>;
    for (const it of items) counts[it.stage]++;
    const num = Number(/^cl-(\d+)$/.exec(call.short_id ?? "")?.[1]);
    const allocating = (call.participants ?? []).filter((p: any) => p?.id && stillAllocating(call, String(p.id), readTo)).map((p: any) => String(p.name ?? ""));
    return { call, items: rankedFirst(items), sweepDocs: Number.isFinite(num) ? docsByCall.get(num) ?? [] : [], counts, allocating };
  });
}
