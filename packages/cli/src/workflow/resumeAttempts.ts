/**
 * How often the daemon started a run's lost runner again: at most three times in six hours, so a runner that dies on
 * start is not restarted forever. Kept in a file, because a daemon restarts too, and one that forgot the count would
 * take up every run it had given up on.
 */

import * as fs from "node:fs";
import { codecastPath } from "../codecastDir.js";
import { writeFileAtomicAsync } from "../fsAtomic.js";

const MAX_RESUMES = 3;
const WINDOW_MS = 6 * 60 * 60_000;

export class ResumeAttempts {
  private starts: Map<string, number[]> | null = null;

  constructor(private readonly log: (line: string) => void, private readonly file = codecastPath("workflow-resumes.json")) {}

  /** Whether the run may be resumed again now. */
  allowed(runId: string, now = Date.now()): boolean {
    return this.recent(runId, now).length < MAX_RESUMES;
  }

  /** Count a resume about to start. On disk before the runner starts; a disk that refuses it leaves the count in memory. */
  async count(runId: string, now = Date.now()): Promise<void> {
    const starts = this.read();
    starts.set(runId, [...this.recent(runId, now), now]);
    for (const id of starts.keys()) if (this.recent(id, now).length === 0) starts.delete(id);
    try {
      await writeFileAtomicAsync(this.file, `${JSON.stringify(Object.fromEntries(starts))}\n`, { mode: 0o600 });
    } catch (err) {
      this.log(`[WORKFLOW] the resumes of ${runId} are counted in memory only, ${this.file} cannot be written: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private recent(runId: string, now: number): number[] {
    return (this.read().get(runId) ?? []).filter((at) => now - at < WINDOW_MS);
  }

  private read(): Map<string, number[]> {
    if (this.starts) return this.starts;
    this.starts = new Map();
    try {
      for (const [id, at] of Object.entries(JSON.parse(fs.readFileSync(this.file, "utf-8")) as Record<string, unknown>)) {
        if (Array.isArray(at)) this.starts.set(id, at.filter((t): t is number => typeof t === "number"));
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.log(`[WORKFLOW] ${this.file} cannot be read, so resumes are counted from now: ${err instanceof Error ? err.message : String(err)}`);
    }
    return this.starts;
  }
}
