import type { InboxSession } from "@codecast/web/store/inboxStore";
import type { CloseRow } from '@codecast/web/lib/sessionClose';
import type { TaskRow } from '@codecast/web/components/triggerTasks';
import { killReviewOf } from '@codecast/web/components/consequential/killReview';

// What Done asks first on the phone, from the same review the web card uses. No React Native in here, so bun tests it directly.

type Row = CloseRow & { _id: string; title?: string | null; is_idle?: boolean; has_pending?: boolean };

export type KillReview = { title: string; message: string; keep: string; confirm: string };

const lossLines = (l: NonNullable<ReturnType<typeof killReviewOf>>) =>
  l.rows.map((r) => `${r.k}: ${r.v}${r.list?.length ? ` (${r.list.join(', ')})` : ''}`);

/** What ending several sessions at once would lose, a line each, for a confirm
 *  that already names them (Clear finished); none when nothing would be. */
export function killLosses(rows: InboxSession[], tasks: TaskRow[], byId: Record<string, InboxSession>): string[] {
  const l = killReviewOf(rows, tasks, Date.now(), byId);
  return l ? lossLines(l) : [];
}

/** The confirm a Kill of this row asks first, or null when it cancels nothing
 *  (no turn in progress, no armed trigger, no queued message). */
export function killReview(row: Row, tasks: TaskRow[], rows?: Record<string, InboxSession>): KillReview | null {
  const l = killReviewOf([row as any], tasks, Date.now(), rows);
  if (!l) return null;
  return { title: `${l.name.replace(/\?$/, '')}: ${l.subject}?`, message: lossLines(l).join('\n'), keep: l.keep ?? 'Keep it', confirm: l.confirm };
}

/** A Kill from any phone surface (the menu, a Stashed row's button): it ends
 *  at once when it cancels nothing, else asks first with the web's review.
 *  `hold` is the kill itself (the undo bar's holdKill); `ask` shows the alert
 *  and runs `confirm` on its destructive button. */
export function reviewedKill(
  row: Row,
  tasks: TaskRow[],
  io: { sessions?: Record<string, InboxSession>; hold: (id: string) => void; ask: (review: KillReview, confirm: () => void) => void },
): void {
  const review = killReview(row, tasks, io.sessions);
  if (!review) { io.hold(row._id); return; }
  io.ask(review, () => io.hold(row._id));
}
