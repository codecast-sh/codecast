// Atomic file writes: a reader never sees half a file. `sync` also fsyncs the
// file before the rename and its directory after, so the write survives a
// crash of the process or the OS. On macOS fsync does not flush the drive's
// own cache (that takes F_FULLFSYNC, which node does not expose), so a power
// cut can still lose the last write.
//
// The light one, for hot state files (turn claims, the Claude SDK host state):
// no fsync unless asked, and no dependency beyond two node builtins, so it
// stays out of the boot graph's way. Config and settings files go through
// atomicWrite.ts, which always fsyncs, resolves symlinks and sweeps stranded
// temp files. A file the daemon rewrites while it runs goes through
// AtomicFileWriter, which keeps every step off the event loop.

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export function writeFileAtomic(file: string, text: string | Uint8Array, opts: { mode?: number; sync?: boolean } = {}): void {
  // pid and a random suffix, opened exclusively: two writes of one file from
  // the same process (or a recycled pid) never share a temp file.
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const fd = fs.openSync(tmp, "wx", opts.mode ?? 0o600);
    try {
      fs.writeFileSync(fd, text);
      if (opts.sync) fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  if (opts.sync) {
    const dir = fs.openSync(path.dirname(file), "r");
    try { fs.fsyncSync(dir); } catch {} finally { fs.closeSync(dir); }
  }
}

/** writeFileAtomic through fs.promises: a disk that stalls holds a worker
 *  thread, not the event loop. */
export async function writeFileAtomicAsync(file: string, text: string | Uint8Array, opts: { mode?: number; sync?: boolean } = {}): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const handle = await fs.promises.open(tmp, "wx", opts.mode ?? 0o600);
    try {
      await handle.writeFile(text);
      if (opts.sync) await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.promises.rename(tmp, file);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  if (opts.sync) {
    const dir = await fs.promises.open(path.dirname(file), "r");
    try { await dir.sync(); } catch {} finally { await dir.close(); }
  }
}

/**
 * One state file's writes, in order and off the event loop. On a swapping Mac
 * (2026-12-08) a synchronous rename held the daemon's loop 9 to 17 s at a time,
 * once per turn start or end, until the watchdog killed it.
 *
 * Writes never overlap. A request made while one is in flight joins the next
 * write, which reads the state as it starts, so the file always ends at the
 * newest state and a stalled disk costs one wait, not one per change. A
 * request settles once a write that read the state after it has landed, and
 * rejects with that write's error.
 */
export class AtomicFileWriter {
  private writing = false;
  private waiting: Array<{ resolve: () => void; reject: (err: unknown) => void }> = [];
  private waitingSync = false;

  constructor(readonly file: string, private readonly read: () => string | Uint8Array, private readonly mode?: number) {}

  write(opts: { sync?: boolean } = {}): Promise<void> {
    const done = new Promise<void>((resolve, reject) => this.waiting.push({ resolve, reject }));
    if (opts.sync) this.waitingSync = true;
    this.next();
    return done;
  }

  private next(): void {
    if (this.writing || this.waiting.length === 0) return;
    const waiters = this.waiting;
    const sync = this.waitingSync;
    this.waiting = [];
    this.waitingSync = false;
    this.writing = true;
    void this.land(sync)
      .then(() => { for (const w of waiters) w.resolve(); }, (err) => { for (const w of waiters) w.reject(err); })
      .finally(() => {
        this.writing = false;
        this.next();
      });
  }

  private async land(sync: boolean): Promise<void> {
    const text = this.read();
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    await writeFileAtomicAsync(this.file, text, { mode: this.mode, sync });
  }
}
