import * as fs from "fs";
import { randomUUID } from "crypto";
import * as path from "path";
import { atomicWriteFile } from "./atomicWrite.js";

/**
 * In-memory-cached, keyed JSON store with debounced async persistence.
 *
 * Replaces the "read-modify-write the whole file on every mutation" pattern that
 * made the sync ledger and position tracker O(total-sessions-ever) per sync. With
 * a large fleet syncing many times a second, fully rewriting a multi-megabyte JSON
 * file synchronously on every `markSynced`/`setPosition` froze the daemon's single
 * event loop — starving heartbeats, message delivery, and the retry-queue timer,
 * and even tripping the 60s Convex client timeouts (which are `setTimeout`-based and
 * so only fire once the blocked loop frees up). Cost also grew without bound because
 * dead-file entries were never pruned.
 *
 * Design:
 *  - Reads hit an in-memory cache loaded once (lazily).
 *  - Mutations update the cache instantly and journal the change (pendingWrites /
 *    pendingDeletes), then schedule a single debounced async flush that coalesces
 *    thousands of mutations into one write.
 *  - Flush re-reads the current on-disk file and applies only the journaled changes
 *    on top — preserving the original per-key "last writer wins" semantics so a
 *    concurrent CLI process (`cast sync`, repair) can't be clobbered wholesale.
 *  - `keepOnLoad` prunes dead entries (e.g. deleted transcripts) so the file stays
 *    small and cost stays bounded.
 *  - `flushSync()` runs on `process.on("exit")` (which fires on the daemon's
 *    SIGTERM/SIGINT graceful shutdown, since those call `process.exit`), so a
 *    restart never loses journaled state. A SIGKILL loses at most one debounce
 *    window, which re-syncs idempotently via server-side uuid dedup.
 */
export class CachedJsonStore<V> {
  private cache: Record<string, V> | null = null;
  private pendingWrites = new Map<string, V>();
  private pendingDeletes = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> | null = null;
  private exitHandlerRegistered = false;
  private prunePromise: Promise<void> | null = null;
  private pruneTouched = new Set<string>();
  private diskStamp: string | null = null;
  /** Keys of the journal an async flush is writing right now; the file does not hold them yet. */
  private inFlightKeys = new Set<string>();

  private readonly filePath: string;
  private readonly flushDelayMs: number;
  private readonly keepOnLoad?: (key: string, value: V) => boolean;
  private readonly keepOnLoadAsync?: (key: string, value: V) => Promise<boolean>;
  private readonly mode?: number;

  constructor(opts: {
    filePath: string;
    /** Debounce window before an async flush; coalesces bursts of mutations. */
    flushDelayMs?: number;
    /** Return false to drop an entry at load time (e.g. its file no longer exists). */
    keepOnLoad?: (key: string, value: V) => boolean;
    keepOnLoadAsync?: (key: string, value: V) => Promise<boolean>;
    /** File mode for the written file (default: the process umask's), e.g. 0o600 for a file naming private things. */
    mode?: number;
  }) {
    this.filePath = opts.filePath;
    this.flushDelayMs = opts.flushDelayMs ?? 1000;
    this.keepOnLoad = opts.keepOnLoad;
    this.keepOnLoadAsync = opts.keepOnLoadAsync;
    this.mode = opts.mode;
  }

  /** A file's mtime, size and inode, or null when there is none. A rename keeps all three, so a temp file's stamp is the stamp of what it becomes. */
  private stampOfDisk(file = this.filePath): string | null {
    try {
      const st = fs.statSync(file);
      return `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch {
      return null;
    }
  }

  private readFromDisk(): Record<string, V> {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf-8"));
        if (parsed && typeof parsed === "object") return parsed as Record<string, V>;
      }
    } catch {
      /* corrupt/partial file — start fresh rather than crash the daemon */
    }
    return {};
  }

  private ensureLoaded(): Record<string, V> {
    if (this.cache) return this.cache;
    this.diskStamp = this.stampOfDisk();
    const data = this.readFromDisk();

    if (this.keepOnLoad) {
      let pruned = 0;
      for (const key of Object.keys(data)) {
        if (!this.keepOnLoad(key, data[key])) {
          delete data[key];
          // Persist the prune through the normal merge-flush path.
          this.pendingDeletes.add(key);
          pruned++;
        }
      }
      if (pruned > 0) this.scheduleFlush();
    }

    this.cache = data;
    this.registerExitFlush();
    if (this.keepOnLoadAsync) this.prunePromise = this.pruneLoaded(data);
    return data;
  }

  private async pruneLoaded(data: Record<string, V>): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
    const keys = Object.keys(data);
    for (let i = 0; i < keys.length; i += 16) {
      await Promise.all(keys.slice(i, i + 16).map(async (key) => {
        if (this.pruneTouched.has(key)) return;
        const keep = await this.keepOnLoadAsync!(key, data[key]).catch(() => true);
        if (!keep && !this.pruneTouched.has(key)) this.delete(key);
      }));
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    this.prunePromise = null;
    this.pruneTouched.clear();
  }

  async prune(): Promise<void> {
    this.ensureLoaded();
    await this.prunePromise;
  }

  /**
   * Opt-in: pick up keys another process wrote to the file since this store last looked, for a store a second process
   * also writes (a terminal's `cast` command beside the daemon). One stat when the file did not change. Keys the disk
   * has are added to the cache, and a key this store changed itself and has not finished flushing keeps its own value.
   * Nothing is removed: a file that is missing or unreadable leaves the cache as it was.
   */
  reloadIfChanged(): void {
    if (!this.cache) return; // not loaded yet: the first read loads the file
    const stamp = this.stampOfDisk();
    if (stamp === null || stamp === this.diskStamp) return;
    this.diskStamp = stamp;
    const disk = this.readFromDisk();
    for (const key of Object.keys(disk)) {
      if (this.pendingWrites.has(key) || this.pendingDeletes.has(key) || this.inFlightKeys.has(key)) continue;
      this.cache[key] = disk[key];
    }
  }

  get(key: string): V | undefined {
    return this.ensureLoaded()[key];
  }

  has(key: string): boolean {
    return key in this.ensureLoaded();
  }

  /** Live reference for fast iteration. Callers must treat it as read-only. */
  getAll(): Record<string, V> {
    return this.ensureLoaded();
  }

  set(key: string, value: V): void {
    const cache = this.ensureLoaded();
    if (this.prunePromise) this.pruneTouched.add(key);
    cache[key] = value;
    this.pendingWrites.set(key, value);
    this.pendingDeletes.delete(key);
    this.scheduleFlush();
  }

  delete(key: string): void {
    const cache = this.ensureLoaded();
    if (this.prunePromise) this.pruneTouched.add(key);
    if (key in cache) delete cache[key];
    this.pendingDeletes.add(key);
    this.pendingWrites.delete(key);
    this.scheduleFlush();
  }

  private hasPending(): boolean {
    return this.pendingWrites.size > 0 || this.pendingDeletes.size > 0;
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushAsync();
    }, this.flushDelayMs);
    // Never keep a short-lived CLI process alive solely to flush — the exit
    // handler guarantees the write happens before the process leaves.
    if (typeof this.flushTimer.unref === "function") this.flushTimer.unref();
  }

  private ensureDir(): void {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }

  /**
   * Build the next on-disk state by re-reading the current file and layering only
   * the journaled changes on top, then serialize. Mirrors the old read-modify-write
   * semantics so a concurrent writer's untouched keys survive.
   *
   * `readStamp` is the stamp of the file the merge read (null when it moved during the read), and `knownFile` says
   * this store had already seen that file, so its write may stand in for a reload.
   */
  private buildMerged(
    writes: Array<[string, V]>,
    deletes: string[],
  ): { data: string; readStamp: string | null; knownFile: boolean } {
    const before = this.stampOfDisk();
    const disk = this.readFromDisk();
    const stable = this.stampOfDisk() === before;
    for (const [k, v] of writes) disk[k] = v;
    for (const k of deletes) delete disk[k];
    return {
      data: JSON.stringify(disk),
      readStamp: stable ? before : null,
      knownFile: stable && before === this.diskStamp,
    };
  }

  private async flushAsync(): Promise<void> {
    if (this.flushing) {
      // A flush is already running; coalesce — it (or a follow-up) will pick up
      // whatever is pending. Re-arm so nothing is stranded.
      this.scheduleFlush();
      return;
    }
    if (!this.hasPending()) return;

    // Snapshot + clear the journal BEFORE any await so concurrent mutations during
    // the async write land in a fresh journal and aren't lost.
    const writes = [...this.pendingWrites.entries()];
    const deletes = [...this.pendingDeletes];
    this.pendingWrites.clear();
    this.pendingDeletes.clear();
    this.inFlightKeys = new Set([...writes.map(([k]) => k), ...deletes]);

    this.flushing = (async () => {
      let merged = this.buildMerged(writes, deletes);
      // Ours alone: a temp another process could write would let the stamp below describe their bytes. Named the way
      // atomicWriteFile names its temps, so the exit flush's sweep removes one a crash stranded (older than 60 s).
      const tmp = path.join(path.dirname(this.filePath), `.${path.basename(this.filePath)}.${process.pid}.${randomUUID()}.tmp`);
      try {
        this.ensureDir();
        for (let attempt = 0; ; attempt++) {
          // The first pass creates the temp exclusively and with the mode from the start, so the data is never in a
          // file looser than it. A later pass rewrites that same temp, which is ours.
          await fs.promises.writeFile(tmp, merged.data, attempt === 0 ? { flag: "wx", mode: this.mode } : {});
          // The umask masks a create mode: set the mode itself, as the doc on `mode` says.
          if (attempt === 0 && this.mode !== undefined) await fs.promises.chmod(tmp, this.mode);
          // Another process may have replaced the file while the temp was being written: layer the journal on that.
          // After the third pass the rename goes ahead and replaces whatever a newer outside write put there.
          if (attempt >= 2 || this.stampOfDisk() === merged.readStamp) break;
          merged = this.buildMerged(writes, deletes);
        }
        // Stamp the temp file before the rename: stat-ing the destination afterwards could catch another process's rename.
        const own = this.stampOfDisk(tmp);
        await fs.promises.rename(tmp, this.filePath);
        if (merged.knownFile) this.diskStamp = own;
      } catch {
        await fs.promises.unlink(tmp).catch(() => {});
        // Re-journal so the next flush retries. Don't clobber a newer pending value.
        for (const [k, v] of writes) if (!this.pendingWrites.has(k) && !this.pendingDeletes.has(k)) this.pendingWrites.set(k, v);
        for (const k of deletes) if (!this.pendingWrites.has(k)) this.pendingDeletes.add(k);
        this.scheduleFlush();
      }
    })();

    try {
      await this.flushing;
    } finally {
      this.flushing = null;
      this.inFlightKeys.clear();
    }
    // Mutations may have queued during the write; ensure they get flushed too.
    if (this.hasPending()) this.scheduleFlush();
  }

  /** Synchronous flush for the process-exit path (async I/O can't run there). */
  flushSync(): void {
    if (!this.hasPending()) return;
    const writes = [...this.pendingWrites.entries()];
    const deletes = [...this.pendingDeletes];
    this.pendingWrites.clear();
    this.pendingDeletes.clear();
    const { data } = this.buildMerged(writes, deletes);
    try {
      this.ensureDir();
      // exit path only: the stamp is left stale, so a later reload reads the file once
      atomicWriteFile(this.filePath, data, this.mode === undefined ? {} : { mode: this.mode });
    } catch {
      for (const [k, v] of writes) if (!this.pendingWrites.has(k)) this.pendingWrites.set(k, v);
      for (const k of deletes) if (!this.pendingWrites.has(k)) this.pendingDeletes.add(k);
    }
  }

  private registerExitFlush(): void {
    if (this.exitHandlerRegistered) return;
    this.exitHandlerRegistered = true;
    process.once("exit", () => this.flushSync());
  }
}

/**
 * A store whose file lives under a directory that can move — CODECAST_DIR.
 *
 * Building the store at import time pins it to whatever the directory resolved
 * to then, so a test that redirected CODECAST_DIR afterwards still wrote the
 * human's real file: one run of the CLI suite rewrote ~/.codecast/positions.json
 * and could drop a position the live daemon had just written (ct-49597).
 *
 * The returned accessor resolves the path on every call and builds a new store
 * when it changes. The store it replaces keeps its own journal and exit flush,
 * so nothing already queued for the old file is lost.
 */
export function rebindingStore<V>(
  resolvePath: () => string,
  opts: { flushDelayMs?: number; keepOnLoad?: (key: string, value: V) => boolean; keepOnLoadAsync?: (key: string, value: V) => Promise<boolean>; mode?: number } = {},
): () => CachedJsonStore<V> {
  let current: { filePath: string; store: CachedJsonStore<V> } | null = null;
  return () => {
    const filePath = resolvePath();
    if (current?.filePath !== filePath) {
      current = { filePath, store: new CachedJsonStore<V>({ filePath, ...opts }) };
    }
    return current.store;
  };
}
