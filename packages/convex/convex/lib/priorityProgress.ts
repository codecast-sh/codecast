// A priority's progress (priority_progress): its session's estimates of how
// far along it is toward its done condition, and each change of that
// condition, which resets the estimate. Every event is kept, so its percent
// can be read as of any moment (shared progressAsOf). Written only by
// `cast priorities set` (priorities cliSet).
import type { Doc } from "../_generated/dataModel";
import {
  PROGRESS_BASIS_MAX,
  PROGRESS_CONFIDENCES,
  type PriorityProgress,
  type PriorityProgressConfidence,
  type PriorityProgressEvent,
} from "@codecast/shared/contracts/priorities";

type Ctx = { db: any };
type Priority = Doc<"priorities">;
type ProgressRow = Doc<"priority_progress">;

/** The most events `show` reads: years of wakes. */
const SHOW_READ = 2000;

/** An estimate from `set`'s flags, or what is wrong with them: a percent, a confidence and a one-line basis are all required. */
export function parseEstimate(pct: number, confidence: string | undefined, basis: string | undefined): Omit<PriorityProgress, "at"> | { error: string } {
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return { error: `progress is a percent from 0 to 100; got ${pct}` };
  if (!PROGRESS_CONFIDENCES.includes(confidence as PriorityProgressConfidence)) return { error: `a progress estimate needs --confidence ${PROGRESS_CONFIDENCES.join("|")}` };
  const line = basis?.trim().replace(/\s+/g, " ") ?? "";
  if (!line) return { error: "a progress estimate needs --basis: one line on what is done and what is left" };
  if (line.length > PROGRESS_BASIS_MAX) return { error: `a progress basis is one line of at most ${PROGRESS_BASIS_MAX} characters; this one is ${line.length}` };
  return { pct: Math.round(pct), confidence: confidence as PriorityProgressConfidence, basis: line };
}

/** When its next event goes: now, or just after its newest one, so events keep the order they were written in whatever the clock. */
export function nextAt(newest: ProgressRow | undefined, now: number): number {
  return newest && newest.created_at >= now ? newest.created_at + 1 : now;
}

/** Its done condition changed (set, reworded or cleared): one goal event, which resets its estimate. */
export async function recordGoalChange(ctx: Ctx, p: Priority, doneWhen: string | undefined, at: number): Promise<void> {
  await ctx.db.insert("priority_progress", { priority_id: p._id, owner: p.user_id, kind: "goal", ...(doneWhen ? { done_when: doneWhen } : {}), created_at: at });
}

export async function recordEstimate(ctx: Ctx, p: Priority, est: Omit<PriorityProgress, "at">, at: number): Promise<PriorityProgress> {
  await ctx.db.insert("priority_progress", { priority_id: p._id, owner: p.user_id, kind: "estimate", pct: est.pct, confidence: est.confidence, basis: est.basis, created_at: at });
  return { ...est, at };
}

/** Its newest `limit` events (every one for `show`), oldest first. */
export async function readProgress(ctx: Ctx, p: Priority, limit: number = SHOW_READ): Promise<ProgressRow[]> {
  const rows: ProgressRow[] = await ctx.db.query("priority_progress").withIndex("by_priority_created", (q: any) => q.eq("priority_id", p._id)).order("desc").take(limit);
  return rows.reverse();
}

/** Its current estimate: its newest event, when that is an estimate (a goal change after it reset it). */
export function currentEstimate(rows: readonly ProgressRow[]): PriorityProgress | undefined {
  const last = rows[rows.length - 1];
  return last?.kind === "estimate" ? { pct: last.pct ?? 0, confidence: last.confidence ?? "low", basis: last.basis ?? "", at: last.created_at } : undefined;
}

/** Its events as `show` sends them, oldest first. */
export function progressHistory(rows: readonly ProgressRow[]): PriorityProgressEvent[] {
  return rows.map((r) => r.kind === "estimate"
    ? { kind: "estimate", pct: r.pct ?? 0, confidence: r.confidence ?? "low", basis: r.basis ?? "", at: r.created_at }
    : { kind: "goal", done_when: r.done_when ?? null, at: r.created_at });
}

/** Whether a new done condition is a change of goal: a rewording of spacing or case is not, so it resets nothing. */
export function goalChanged(before: string | undefined, after: string): boolean {
  const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
  return norm(before ?? "") !== norm(after);
}
