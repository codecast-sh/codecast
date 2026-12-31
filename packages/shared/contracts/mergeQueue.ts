// A repository's own merge queue as the Deploys page reads it (docs/architecture/deploys.md DP21). Union's `line.ts land`
// keeps the whole queue as one JSON state in the message of the commit at `refs/line/queue/<branch>` on origin, so a place
// outlives the session that took it. That state is the only record: codecast reads it when a page asks and keeps no copy.

export type QueueHoldKind = "red" | "conflict" | "moved" | "empty" | "unread" | "dropped" | "refused" | "unapproved";

export interface MergeQueueEntry {
  task: string;
  run: string | null;
  sha: string;
  /** Approved and waiting its turn, in a group CI judges, or unable to land until something changes. */
  state: "waiting" | "testing" | "held";
  /** Its turn, 1 next, as the queue numbered it; null while held. */
  place: number | null;
  /** Ready: when its landing first met every rule and it joined. No hold or new commit moves it. */
  since: number;
  /** When its present state began. */
  state_at: number;
  /** How long it stood in each state, up to the queue's reading. */
  spent: { waiting: number; testing: number; held: number };
  /** What a waiting one waits for beyond its turn. */
  why: string | null;
  /** The stacked group CI judges it in: which one of how many, and CI's verdict once the queue has it. */
  group: { number: number; of: number; green: boolean | null } | null;
  hold: { kind: QueueHoldKind | "other"; why: string; at: number } | null;
}

export interface MergeQueue {
  /** When codecast read it. */
  at: number;
  entries: MergeQueueEntry[];
  /** How many stand in line, the held ones left out. */
  of: number;
  /** Until when a landing has claimed the queue's work; null when none has. */
  worked_until: number | null;
  /** What landed lately: the entry's commit and the one main holds it as. */
  landed: Array<{ task: string; sha: string; as: string; at: number }>;
}

/** `none`: the repository keeps no such queue. `unread`: it could not be read this time, so nothing is known of anyone's
 *  place. `no_access`: codecast, or the viewer, cannot read the repository on GitHub, which lasts until someone gives it access. */
export type MergeQueueRead = { state: "read"; queue: MergeQueue } | { state: "none"; at: number } | { state: "unread" | "no_access"; at: number; why: string };

const HOLDS: ReadonlySet<string> = new Set<QueueHoldKind>(["red", "conflict", "moved", "empty", "unread", "dropped", "refused", "unapproved"]);
const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
const str = (x: unknown): string | null => (typeof x === "string" && x ? x : null);

/** The queue in a state's text. Throws, saying what is wrong, on anything that is not a version it knows: a half-read
 *  queue would show changes in places they do not have. */
export function parseMergeQueue(text: string, at: number): MergeQueue {
  let s: any;
  try { s = JSON.parse(text); } catch { throw new Error("The merge queue's record is not readable"); }
  if (s?.v !== 1) throw new Error(`The merge queue's record is version ${String(s?.v)}, which this page does not know`);
  if (!Array.isArray(s.entries) || !Array.isArray(s.groups) || !Array.isArray(s.landed)) throw new Error("The merge queue's record is incomplete");
  const groups: any[] = s.groups;
  const entries = s.entries.map((e: any): MergeQueueEntry => {
    const task = str(e?.task), sha = str(e?.sha), since = num(e?.since), stateAt = num(e?.state_at), place = num(e?.place);
    const state = e?.state === "waiting" || e?.state === "testing" || e?.state === "held" ? e.state : null;
    if (!task || !sha || since === null || stateAt === null || !state || (state !== "held" && place === null)) throw new Error("The merge queue's record is incomplete");
    const g = state === "testing" ? groups.findIndex((x) => Array.isArray(x?.stack) && x.stack.some((y: any) => y?.sha === sha)) : -1;
    const verdict = g < 0 ? null : groups[g].verdicts?.[groups[g].stack.length];
    const spent = { waiting: num(e.spent?.waiting) ?? 0, testing: num(e.spent?.testing) ?? 0, held: num(e.spent?.held) ?? 0 };
    spent[state as keyof typeof spent] += Math.max(0, at - stateAt);
    return {
      task, sha, run: str(e.run), state, since, state_at: stateAt, spent, place: state === "held" ? null : place, why: str(e.why),
      group: g < 0 ? null : { number: g + 1, of: groups.length, green: typeof verdict?.green === "boolean" ? verdict.green : null },
      hold: state === "held" ? { kind: HOLDS.has(e.hold?.kind) ? e.hold.kind : "other", why: str(e.hold?.why) ?? "No reason was recorded", at: num(e.hold?.at) ?? stateAt } : null,
    };
  });
  const of = entries.filter((e: MergeQueueEntry) => e.state !== "held").length;
  return {
    at, entries, of, worked_until: num(s.worker?.until),
    landed: s.landed.flatMap((l: any) => (str(l?.task) && str(l?.sha) && str(l?.as) && num(l?.at) !== null ? [{ task: l.task, sha: l.sha, as: l.as, at: l.at }] : [])),
  };
}

/** A run's entry: the one it wrote, else its task's, since a change sent again keeps the place its first run took. */
export const queueEntryOf = (q: MergeQueue, run: { _id: string; task_short_id: string | null }): MergeQueueEntry | null =>
  q.entries.find((e) => e.run === run._id) ?? (run.task_short_id ? q.entries.find((e) => e.task === run.task_short_id) : undefined) ?? null;
