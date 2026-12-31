import fs from "node:fs";
import { writeFileAtomic } from "./fsAtomic.js";

// The sessions this daemon parked, kept on disk so a restart keeps beating them.
//
// A parked session holds no pane and no process, so nothing a booting daemon
// scans finds it: liveness reconcile looks for agents, transcript sync for
// writers. Held only in memory, the set emptied on every restart, the parked
// sessions stopped beating, and the inbox filed sessions whose Ship run was
// still live under Needs You, because a run wake counts only on a beating
// session (ct-102132, after a `cast update` restart on 2026-11-26).
//
// An entry leaves when the session wakes or is torn down, or when the server
// answers that it has no row for it: a finished session that waits on nothing
// loses its row an hour after its park (convex lib/parkedRetirement.ts). There
// is no age limit here, so a park that still waits on a wake keeps beating.
//
// Each park keeps its time, so that a status record from before it, replayed at
// boot, is not taken for a wake (daemon.ts publishHookStatus). The file is the
// array of ids it always was, with the times in one object at its end: a version
// from before the times skips whatever is not a string, so it still finds every id.

/**
 * A set of parked session ids that writes itself to `file` on every change,
 * once `restore` has named the file. Before that it is a plain set, so tests
 * that import the daemon never touch the real ledger.
 */
export class ParkLedger extends Set<string> {
  private file: string | null = null;
  private readonly times = new Map<string, number>();

  /** Read the ledger and start persisting. Returns the ids restored. */
  restore(file: string, skip: (sessionId: string) => boolean = () => false): string[] {
    this.file = file;
    const restored: string[] = [];
    const now = Date.now();
    let raw: unknown = [];
    let writtenAt = now;
    try {
      raw = JSON.parse(fs.readFileSync(file, "utf-8"));
      // Read before the save below moves it: a park with no time of its own was made by then.
      writtenAt = fs.statSync(file).mtimeMs;
    } catch {}
    const entries: unknown[] = Array.isArray(raw) ? raw : [];
    const times = entries.find((e): e is { parked_at: Record<string, unknown> } => !!(e as { parked_at?: unknown } | null)?.parked_at)?.parked_at ?? {};
    for (const id of entries) {
      if (typeof id !== "string" || skip(id) || super.has(id)) continue;
      const at = times[id];
      super.add(id);
      // Never ahead of now: a clock set back would hold every wake off until it caught up.
      this.times.set(id, Math.min(typeof at === "number" ? at : writtenAt, now));
      restored.push(id);
    }
    this.save();
    return restored;
  }

  /** Stop persisting (tests): later changes write nothing. */
  detach(): void {
    this.file = null;
  }

  /** Park a session, or park again one that was up in between. */
  add(id: string, at = Date.now()): this {
    super.add(id);
    this.times.set(id, at);
    this.save();
    return this;
  }

  delete(id: string): boolean {
    const had = super.delete(id);
    this.times.delete(id);
    if (had) this.save();
    return had;
  }

  /** When the session was parked (ms), or undefined when it is not. */
  parkedAt(id: string): number | undefined {
    return this.times.get(id);
  }

  private save(): void {
    if (!this.file) return;
    try { writeFileAtomic(this.file, JSON.stringify([...this, { parked_at: Object.fromEntries(this.times) }])); } catch {}
  }
}
