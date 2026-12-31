/**
 * The mark of a check that is only waiting: a file, named by CAST_QUEUE_MARK, that is there while the check waits for a
 * machine or for its turn on one and gone while any part of it works. Whoever wants the check stopped while it still
 * waits takes the file (workflow/queuedStop.ts), and the check takes it away itself before it starts to work. Taking a
 * file away succeeds for one of the two, so a check that has started always finishes and one that was stopped never
 * starts. scripts/flow-check.sh keeps the same mark between its asks.
 *
 * A pass that outlived its ask's wait compiles on for the next ask to pick up, so it is work too: the ask that left it
 * holds the mark down (leftRunning) and says so on its STILL_RUNNING and STILL_ON_HOST lines, which keep flow-check.sh's mark down after it.
 *
 * The file holds what waits, then the projects that passed already, for whoever stops it to say.
 */
import * as fs from "node:fs";

export const QUEUE_MARK_ENV = "CAST_QUEUE_MARK";
/** The projects that passed on flow-check.sh's earlier asks. */
export const QUEUE_PASSED_ENV = "CAST_QUEUE_PASSED";
/** Start the lines on stderr naming the projects whose pass runs on after the ask, on this machine and on a host. */
export const STILL_RUNNING = "cast: still running: ";
export const STILL_ON_HOST = "cast: still running on a host: ";

export class QueueMark {
  private waiting = 0;
  private working = 0;
  private held = false;
  private taken = false;
  private readonly passed = new Set((process.env[QUEUE_PASSED_ENV] ?? "").split(/\s+/).filter(Boolean));
  /** The projects a host was left compiling. */
  readonly onHost = new Set<string>();

  constructor(private readonly file: string | undefined = process.env[QUEUE_MARK_ENV] || undefined) {}

  /** Bring the file in line with what runs. False once somebody else has taken it. */
  private settle(): boolean {
    if (!this.file || this.taken) return !this.taken;
    const idle = this.waiting > 0 && this.working === 0;
    if (idle && !this.held) {
      // It is renamed into place, so whoever takes it reads it whole. A mark that cannot be written only means the
      // check is waited for, as without one.
      const next = `${this.file}.new`;
      try { fs.writeFileSync(next, `typecheck\n${[...this.passed].join(" ")}\n`); fs.renameSync(next, this.file); this.held = true; } catch { fs.rmSync(next, { force: true }); }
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

  pass(project: string): void { this.passed.add(project); }

  /** A pass for these projects runs on whatever becomes of this ask: the check no longer only waits, to the ask's end. */
  leftRunning(onHost: string[] = []): void {
    for (const p of onHost) this.onHost.add(p);
    this.work();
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
