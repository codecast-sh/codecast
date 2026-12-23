/**
 * The mark of a check that is only waiting: a file, named by CAST_QUEUE_MARK, that is there while the check waits for a
 * machine or for its turn on one and gone while any part of it works. Whoever wants the check stopped while it still
 * waits takes the file (workflow/queuedStop.ts), and the check takes it away itself before it starts to work. Taking a
 * file away succeeds for one of the two, so a check that has started always finishes and one that was stopped never
 * starts. scripts/flow-check.sh keeps the same mark between its asks.
 */
import * as fs from "node:fs";

export const QUEUE_MARK_ENV = "CAST_QUEUE_MARK";

export class QueueMark {
  private waiting = 0;
  private working = 0;
  private held = false;
  private taken = false;

  constructor(private readonly file: string | undefined = process.env[QUEUE_MARK_ENV] || undefined) {}

  /** Bring the file in line with what runs. False once somebody else has taken it. */
  private settle(): boolean {
    if (!this.file || this.taken) return !this.taken;
    const idle = this.waiting > 0 && this.working === 0;
    if (idle && !this.held) {
      // A mark that cannot be written only means the check is waited for, as without one.
      try { fs.writeFileSync(this.file, "typecheck"); this.held = true; } catch {}
    } else if (!idle && this.held) {
      this.held = false;
      try { fs.unlinkSync(this.file); } catch (err) { this.taken = (err as NodeJS.ErrnoException).code === "ENOENT"; }
    }
    return !this.taken;
  }

  /** It waits in a queue from now until the returned call, which says whether it may still start. */
  wait(): () => boolean {
    this.waiting++;
    this.settle();
    let over = false;
    return () => {
      if (!over) { over = true; this.waiting--; }
      return this.settle();
    };
  }

  /** Some part of it works from now until the returned call; null when it was stopped while it waited, and must not start. */
  work(): (() => void) | null {
    this.working++;
    if (!this.settle()) return null;
    let over = false;
    return () => { if (!over) { over = true; this.working--; this.settle(); } };
  }
}

/** This process's own mark. */
export const queueMark = new QueueMark();
