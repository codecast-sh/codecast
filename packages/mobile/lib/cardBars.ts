// The trigger bars under a phone inbox card, as the desktop rail draws them
// (GlobalSessionPanel CardBars): the triggers that fire into the card's
// session, folded to one line ("strip"), one line each ("full"), or none
// ("hidden", the default; the ⋯ menu's "Triggers and runs on cards"). No
// React Native here, so lib/cardBars.test.ts reads the lines.
import { isTriggerFailing, taskDisplayTitle, type TaskRow, type TriggerRow } from '@codecast/web/components/triggerTasks';
import { schedAccent, type SchedAccent } from '@codecast/web/lib/triggerAccent';
import type { CardBarsMode } from '@codecast/web/lib/uiPrefDefaults';

type CardSession = { _id: string; agent_task_id?: string | null };

/** The trigger rows a card carries: those that fire into its session, were
 *  made by it, or run it (the desktop's scheduleBarRowsFor). */
export function cardTriggerRows(rows: readonly TriggerRow[], session: CardSession): TriggerRow[] {
  return rows.filter((r) =>
    r.task.originating_conversation_id === session._id
    || r.task.created_by_conversation_id === session._id
    || (!!session.agent_task_id && r.task._id === session.agent_task_id));
}

/** The accent a bar's bolt wears: the run going comes before a failed last run, as on a running row (lib/triggerAccent). */
export const boltAccent = (accent: SchedAccent, runLive: boolean): SchedAccent => (runLive ? 'running' : accent);

/** The dot a dock row wears: one, and a run going comes before a failed last run here too. */
export const dockDot = (task: { status: string; last_run_failed?: boolean }, runLive: boolean): 'running' | 'failed' | null =>
  task.status === 'running' || runLive ? 'running' : isTriggerFailing(task) ? 'failed' : null;

/** `tasks`: the triggers the line stands for, so the bar can ask whether one of them is paused with a run going. */
export type CardBarLine = { key: string; title: string; accent: SchedAccent; tasks: readonly TaskRow[] };

const ACCENT_RANK: Record<SchedAccent, number> = { running: 0, attention: 1, normal: 2, paused: 3 };

/** The lines a card draws under itself in `mode`: in a strip, one line that
 *  speaks for the most urgent trigger (running, then flagged, then the next
 *  to fire) and names the count when there are several. */
export function cardBarLines(rows: readonly TriggerRow[], mode: CardBarsMode): CardBarLine[] {
  if (mode === 'hidden' || rows.length === 0) return [];
  if (mode === 'full') return rows.map((r) => ({ key: r.task._id, title: taskDisplayTitle(r.task), accent: schedAccent(r.task), tasks: [r.task] }));
  const primary = rows.reduce((best, r) => {
    const d = ACCENT_RANK[schedAccent(r.task)] - ACCENT_RANK[schedAccent(best.task)];
    if (d !== 0) return d < 0 ? r : best;
    return (r.task.run_at ?? Infinity) < (best.task.run_at ?? Infinity) ? r : best;
  });
  const title = rows.length === 1 ? taskDisplayTitle(primary.task) : `${rows.length} triggers · ${rows.map((r) => taskDisplayTitle(r.task)).join(' · ')}`;
  return [{ key: 'strip', title, accent: schedAccent(primary.task), tasks: rows.map((r) => r.task) }];
}
