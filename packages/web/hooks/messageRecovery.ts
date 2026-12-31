// What useConversationMessages' recovery poll remembers between its ticks: which reads of the newest page failed, how long the
// local rows have been ahead of the server's count, and what the last tick saw.

/** One look of the poll at a conversation: the server's count and the rows held here. */
export interface RecoveryLook { id: string; count: number; held: number }

const AHEAD_TICKS = 10;

export class MessageRecovery {
  private failed = new Map<string, { n: number; at: number }>();
  private ahead = { id: "", ticks: 0 };
  private last: RecoveryLook | null = null;
  private asked: string | null = null;

  /** A read of the newest page failed: it is due again after 2, 4, 8 ... 30 s. */
  readFailed(id: string): void {
    const n = (this.failed.get(id)?.n ?? 0) + 1;
    this.failed.set(id, { n, at: Date.now() + Math.min(1000 * 2 ** n, 30_000) });
  }

  readDone(id: string): void {
    this.failed.delete(id);
  }

  /** The rows held here are more than the server counts. Local ahead can be a benign race (the tail delivered rows before the
   *  debounced message_count patch landed), so it has to persist before it is taken for a delete: true then, and once. */
  staysAhead(id: string): boolean {
    this.ahead = { id, ticks: this.ahead.id === id ? this.ahead.ticks + 1 : 1 };
    if (this.ahead.ticks < AHEAD_TICKS) return false;
    this.ahead.ticks = 0;
    return true;
  }

  /** Records what this tick saw and returns what the one before it saw of the same conversation, to tell whether a count that
   *  went up was explained by rows that came in. */
  look(id: string, count: number, held: number): RecoveryLook | null {
    const before = this.last?.id === id ? this.last : null;
    this.last = { id, count, held };
    this.ahead.ticks = 0;
    return before;
  }

  /** Whether an empty window reads the newest page now: a failed read after its wait, or a window whose rows were dropped. */
  newestDue(id: string, before: RecoveryLook | null): boolean {
    const failed = this.failed.get(id);
    return (!!failed && Date.now() >= failed.at) || (before?.held ?? 0) > 0;
  }

  /** A read forward found nothing newer. How many messages the count went up by beyond the rows that came in (they landed below
   *  the newest row, as with a clock ahead), told once per count. 0 for a long thread opened on its tail, which is not asked. */
  unexplained(id: string, count: number, before: RecoveryLook | null, held: number): number {
    const missing = before ? count - before.count - (held - before.held) : 0;
    const key = `${id}.${count}`;
    if (missing <= 0 || this.asked === key) return 0;
    this.asked = key;
    return missing;
  }
}
