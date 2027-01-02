import { EventEmitter } from "events";
import * as fs from "fs";
import * as path from "path";
import { watch as chokidarWatch, type FSWatcher as ChokidarWatcher } from "chokidar";
import { walkFiles, type WalkFile } from "./fsWalk.js";
import type { ScanPolicy } from "./workers/scanTypes.js";

export type WatcherEvent = "add" | "change" | "unlink";
type WatcherCallback = (filePath: string, eventType: WatcherEvent) => void;

const supportsRecursiveWatch = process.platform === "darwin" || process.platform === "win32";

// Floor between two safety-net rescans of the tree (native path). The rescan
// exists only to catch files whose change bun's coalescing dropped, so it may
// lag by this much; the per-file probe is what carries live latency. One walk
// of ~/.claude/projects (3.6k dirs, 18k files) costs ~80ms of pool-thread time
// warm, so this cadence is a few percent of one core while sessions stream.
const DEFAULT_RESCAN_INTERVAL_MS = 2_000;

// All watches of a process share one inotify instance, and a user has a fixed
// number of them (fs.inotify.max_user_instances, 128 on many systems), one per
// running agent. With none left, every path fails on its own: one daemon start
// logged 17,582 errors in 12 seconds and then ran without a single watch. So
// the first failure ends the attempt, and the watch is opened again once one is
// free. Until then each wait ends in one walk of the tree for what changed: most
// clients' transcripts have no other way in.
const RETRY_FIRST_MS = 30_000;
const RETRY_MAX_MS = 60_000;
const noInstanceLeft = (err: unknown): boolean => (err as NodeJS.ErrnoException)?.code === "EMFILE";

/** Whether `relDir` and every ancestor of it pass `dirFilter`. */
export function dirAllowedUnder(dirFilter: (relativeDirPath: string) => boolean, relDir: string): boolean {
  if (!relDir || relDir === ".") return true;
  let prefix = "";
  for (const seg of relDir.split(path.sep)) {
    prefix = prefix ? `${prefix}${path.sep}${seg}` : seg;
    if (!dirFilter(prefix)) return false;
  }
  return true;
}

/**
 * The chokidar `ignored` predicate for a dirFilter. chokidar asks it for
 * files as well as directories, and for a file it asks BEFORE it has a stat.
 * A dirFilter only knows directories, so a path is judged by the directory
 * it sits in unless chokidar says it is a directory itself. Feeding a file
 * path straight into the dirFilter refused every transcript (a claude
 * `<slug>/<uuid>.jsonl` is not a session dir), so on Linux the watchers
 * saw only directory events and ingest fell back to the watchdog sweep.
 */
export function chokidarIgnored(
  watchPath: string,
  dirFilter: (relativeDirPath: string) => boolean,
): (target: string, stats?: fs.Stats) => boolean {
  return (target, stats) => {
    const rel = path.relative(watchPath, target);
    if (!rel || rel.startsWith("..")) return false;
    return !dirAllowedUnder(dirFilter, stats?.isDirectory() ? rel : path.dirname(rel));
  };
}

export class RecursiveWatcher extends EventEmitter {
  private fsWatcher: fs.FSWatcher | null = null;
  private chokidarWatcher: ChokidarWatcher | null = null;
  // Per-file probe timers (native path): a burst of appends to one transcript
  // coalesces into a single stat.
  private probeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private rescanTimer: ReturnType<typeof setTimeout> | null = null;
  private rescanRunning = false;
  private rescanRequested = false;
  private lastRescanEndedAt = 0;
  // Last-seen mtimeMs per filter-matching file, so a probe or rescan emits only
  // files that are new or actually changed — not every file it walks past.
  private knownMtime = new Map<string, number>();
  // Bumped by every stop(): async work still in flight from the previous
  // start() checks it and drops its results instead of writing into a fresh
  // watcher's state.
  private generation = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryWaitMs = 0;
  // Opening again after a stretch without a watch: what changed since the last walk is news.
  private resuming = false;
  private retryFirstMs: number;
  // The walk that recorded what was there: later walks compare with it.
  private walked: Promise<void> = Promise.resolve();
  private primed: Promise<void> = Promise.resolve();
  private isPrimed = false;
  private primingStartedAt = 0;
  private watchPath: string;
  private filter: (relativePath: string) => boolean;
  private dirFilter: (relativeDirPath: string) => boolean;
  private callback: WatcherCallback;
  private onExisting: ((files: WalkFile[]) => void | Promise<void>) | null;
  private scanPolicy?: ScanPolicy;
  private scanController = new AbortController();
  private mode: "native" | "chokidar";
  private maxDepth: number;
  private debounceMs: number;
  private rescanIntervalMs: number;

  constructor(opts: {
    scanPolicy?: ScanPolicy;
    mode?: "native" | "chokidar";
    path: string;
    filter: (relativePath: string) => boolean;
    /**
     * Whether to descend into a directory. `filter` only ever sees FILES, so
     * without this the walk recurses through every directory under the root and
     * merely discards what it finds — on a code repository that means walking
     * node_modules on priming and again on every rescan, forever.
     *
     * Defaults to descending everywhere, so callers that don't set it behave
     * exactly as before.
     */
    dirFilter?: (relativeDirPath: string) => boolean;
    callback: WatcherCallback;
    /**
     * Receives every filter-matching file the priming walk found, with stats.
     * Callers that used to walk the tree themselves on start (to emit recent
     * files, sorted) can take them from this one walk instead of running a
     * second one over the same tens of thousands of files. Native path only.
     */
    onExisting?: (files: WalkFile[]) => void | Promise<void>;
    maxDepth?: number;
    debounceMs?: number;
    rescanIntervalMs?: number;
    /** First wait before a watch refused for want of an instance is tried again. */
    retryFirstMs?: number;
  }) {
    super();
    this.scanPolicy = opts.scanPolicy;
    this.mode = opts.mode ?? (supportsRecursiveWatch ? "native" : "chokidar");
    this.watchPath = opts.path;
    this.filter = opts.filter;
    this.dirFilter = opts.dirFilter ?? (() => true);
    this.callback = opts.callback;
    this.onExisting = opts.onExisting ?? null;
    this.maxDepth = opts.maxDepth ?? Infinity;
    this.debounceMs = opts.debounceMs ?? 100;
    this.rescanIntervalMs = opts.rescanIntervalMs ?? DEFAULT_RESCAN_INTERVAL_MS;
    this.retryFirstMs = opts.retryFirstMs ?? RETRY_FIRST_MS;
  }

  start(): void {
    if (this.fsWatcher || this.chokidarWatcher) return;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }

    if (!fs.existsSync(this.watchPath)) {
      fs.mkdirSync(this.watchPath, { recursive: true });
    }

    this.scanController = new AbortController();
    this.primingStartedAt = Date.now();
    if (this.mode === "native") {
      this.startFsWatch();
    } else {
      this.startChokidar();
    }
  }

  /** Resolves once the priming walk has recorded every existing file (native
   *  path); immediately on the chokidar path. */
  whenPrimed(): Promise<void> {
    return this.primed;
  }

  // Every ancestor of `relDir` must pass dirFilter — the native watch cannot be
  // pruned, so events from rejected subtrees still arrive and must be ignored
  // the same way the walk ignores them. Mirrors chokidar's `ignored` below.
  private isDirAllowed(relDir: string): boolean {
    return dirAllowedUnder(this.dirFilter, relDir);
  }

  private startFsWatch(): void {
    const gen = ++this.generation;
    this.isPrimed = false;

    // Open the watch BEFORE priming, so nothing written during the walk is
    // missed; the probe path below is correct for an unprimed file (it emits).
    this.fsWatcher = fs.watch(this.watchPath, { recursive: true }, (_eventType, filename) => {
      if (gen === this.generation) this.onNativeEvent(filename == null ? null : String(filename));
    });

    this.fsWatcher.on("error", (err: Error) => {
      if (gen === this.generation) this.emit("error", err);
    });

    // Prime known mtimes so pre-existing files don't flood as "add" on the first
    // rescan, and so a later append to one of them reads as "change" (mirrors
    // chokidar's ignoreInitial). Async: the tree can hold tens of thousands of
    // files, and this also runs on every wake-from-sleep restart.
    const existing: WalkFile[] = [];
    this.primed = this.walkTree(gen, false, this.onExisting ? (f) => existing.push(f) : undefined)
      .then(async () => {
        if (gen !== this.generation) return;
        this.isPrimed = true;
        // Priming IS a walk: pace the first rescan from it.
        this.lastRescanEndedAt = Date.now();
        await this.onExisting?.(existing);
        if (gen !== this.generation) return;
        this.emit("ready");
        this.requestRescan();
      }).catch(error => { if (gen === this.generation) this.emit("error", error); });
  }

  // One native event. Some bun builds coalesce a same-tick burst of
  // filesystem events into a SINGLE callback carrying only the first event's
  // filename (bun 1.3.14/macOS: four synchronous writes surfaced one callback;
  // 1.4.4/macOS delivered all four, each with its filename). So the named file
  // gets a direct probe — one stat, the hot path for a session appending to
  // its transcript — and every event also requests a throttled rescan of the
  // whole tree, which is what recovers the siblings a coalescing build
  // dropped, wherever in the tree they sit.
  //
  // Before this the rescan was the ONLY path, ran 100ms after every event, and
  // walked the named file's entire subtree synchronously. Under ~/.claude/
  // projects that is one project's 1700 directories per append, per session —
  // several full walks a second on the main thread, and a 42s freeze whenever
  // the disk was busy.
  private onNativeEvent(filename: string | null): void {
    if (filename) {
      const full = path.join(this.watchPath, filename);
      const rel = path.relative(this.watchPath, full);
      const depth = rel.split(path.sep).length;
      if (rel.startsWith("..") || !this.isDirAllowed(path.dirname(rel))) return;
      if (depth <= this.maxDepth && this.filter(rel) && this.isDirAllowed(path.dirname(rel))) {
        this.scheduleProbe(full);
      } else {
        // A directory appearing (a new project or session subdir) is rare and
        // structural: whatever landed inside it in the same burst has no event
        // of its own, so don't make it wait out the throttle.
        const gen = this.generation;
        fs.promises.stat(full)
          .then((st) => { if (gen === this.generation && st.isDirectory() && depth < this.maxDepth && this.isDirAllowed(rel)) this.requestRescan(true); })
          .catch(() => {});
        return;
      }
    }
    this.requestRescan();
  }

  private scheduleProbe(full: string): void {
    const existing = this.probeTimers.get(full);
    if (existing) clearTimeout(existing);
    const gen = this.generation;
    this.probeTimers.set(full, setTimeout(() => {
      this.probeTimers.delete(full);
      void this.probe(gen, full);
    }, this.debounceMs));
  }

  private async probe(gen: number, full: string): Promise<void> {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(full);
    } catch {
      // Deleted before the probe ran. A file this watcher had seen is an
      // unlink worth reporting; one it never recorded was a transient.
      if (gen === this.generation && this.knownMtime.delete(full)) this.callback(full, "unlink");
      return;
    }
    if (gen !== this.generation || !stat.isFile()) return;
    // While priming is still walking, the walk may stat this file AFTER the
    // write that raised the event and record the new mtime first; the event is
    // the only evidence of that change, so an unprimed probe always emits.
    this.noteMtime(full, stat.mtimeMs, true, !this.isPrimed);
  }

  private noteMtime(full: string, mtime: number, emit: boolean, force = false): void {
    const prev = this.knownMtime.get(full);
    if (prev !== undefined && mtime <= prev && !force) return;
    if (prev === undefined || mtime > prev) this.knownMtime.set(full, mtime);
    if (emit) this.callback(full, prev === undefined ? "add" : "change");
  }

  // At most one tree walk in flight, and at most one per rescanIntervalMs
  // after the previous one ENDED — so a walk that is slow because the disk is
  // busy paces the next one instead of stacking behind it.
  private requestRescan(urgent = false): void {
    if (!this.isPrimed) return;
    if (this.rescanRunning) {
      this.rescanRequested = true;
      return;
    }
    const wait = urgent
      ? this.debounceMs
      : Math.max(this.debounceMs, this.lastRescanEndedAt + this.rescanIntervalMs - Date.now());
    if (this.rescanTimer) {
      if (!urgent) return;
      clearTimeout(this.rescanTimer); // pull a throttled walk forward
    }
    this.rescanTimer = setTimeout(() => {
      this.rescanTimer = null;
      const gen = this.generation;
      void this.runRescan().catch(error => { if (gen === this.generation) this.emit("error", error); });
    }, wait);
  }

  private async runRescan(): Promise<void> {
    const gen = this.generation;
    this.rescanRunning = true;
    this.rescanRequested = false;
    try {
      await this.primed;
      if (gen === this.generation) await this.walkTree(gen, true);
    } finally {
      if (gen === this.generation) {
        this.rescanRunning = false;
        this.lastRescanEndedAt = Date.now();
        if (this.fsWatcher) this.requestRescan();
      }
    }
  }

  // Walk the tree, recording each filter-matching file's mtime. With emit=true,
  // fire the callback for any file that is new or whose mtime advanced since it
  // was last seen; emit=false only records state (priming).
  private async walkTree(gen: number, emit: boolean, collect?: (f: WalkFile) => void): Promise<void> {
    const unseen = emit ? new Set(this.knownMtime.keys()) : new Set<string>();
    await walkFiles(
      this.watchPath,
      { maxDepth: this.maxDepth, dirFilter: this.dirFilter, fileFilter: this.filter, policy: this.scanPolicy, signal: this.scanController.signal },
      (f) => {
        if (gen !== this.generation) return;
        unseen.delete(f.path);
        collect?.(f);
        this.noteMtime(f.path, f.stat.mtimeMs, emit || this.mode === "native" && f.stat.mtimeMs >= this.primingStartedAt + 1);
      },
    );
    for (const file of unseen) {
      if (gen !== this.generation) return;
      await this.probe(gen, file);
    }
  }

  private startChokidar(): void {
    const gen = ++this.generation;
    this.isPrimed = false;
    const opened = this.chokidarWatcher = chokidarWatch(this.watchPath, {
      persistent: true,
      ignoreInitial: true,
      depth: this.maxDepth,
      // Unlike the native path, chokidar CAN be told not to descend — which
      // matters more here, since it opens a real watch per directory.
      ignored: chokidarIgnored(this.watchPath, this.dirFilter),
      awaitWriteFinish: {
        stabilityThreshold: this.debounceMs,
        pollInterval: Math.max(20, this.debounceMs / 2),
      },
    });

    // The priming walk below needs no watch, so it finishes without one.
    let giveUp = () => {};
    const gaveUp = new Promise<void>((resolve) => { giveUp = resolve; });

    this.chokidarWatcher.on("add", (filePath) => {
      if (gen !== this.generation) return;
      const rel = path.relative(this.watchPath, filePath);
      if (this.filter(rel)) this.callback(filePath, "add");
    });

    this.chokidarWatcher.on("change", (filePath) => {
      if (gen !== this.generation) return;
      const rel = path.relative(this.watchPath, filePath);
      if (this.filter(rel)) this.callback(filePath, "change");
    });

    this.chokidarWatcher.on("unlink", (filePath) => {
      if (gen !== this.generation) return;
      const rel = path.relative(this.watchPath, filePath);
      if (this.filter(rel)) this.callback(filePath, "unlink");
    });

    this.chokidarWatcher.on("error", (err: unknown) => {
      if (gen !== this.generation || this.chokidarWatcher !== opened) return;
      if (noInstanceLeft(err)) {
        this.chokidarWatcher = null;
        void opened.close();
        giveUp();
        const first = this.retryWaitMs === 0;
        this.scheduleReopen();
        if (first) this.emit("error", new Error(`no file watches on ${this.watchPath}: this user's inotify instances are all in use (fs.inotify.max_user_instances); trying again until one is free`, { cause: err }));
        return;
      }
      this.emit("error", err instanceof Error ? err : new Error(String(err)));
    });

    const ready = new Promise<void>(resolve => {
      const signal = this.scanController.signal;
      const done = () => { signal.removeEventListener("abort", done); resolve(); };
      this.chokidarWatcher!.once("ready", done);
      signal.addEventListener("abort", done, { once: true });
    });
    const opening = Promise.race([ready, gaveUp]);
    const resuming = this.resuming;
    this.resuming = false;
    const existing: WalkFile[] = [];
    // Resuming walks once every watch is open, so no change falls between the two.
    this.walked = (async () => {
      if (resuming) await opening;
      if (gen === this.generation) await this.walkTree(gen, resuming, this.onExisting && !resuming ? f => existing.push(f) : undefined);
    })();
    const prime = async () => {
      await this.walked;
      await opening;
      if (gen !== this.generation) return;
      this.isPrimed = true;
      if (!resuming) await this.onExisting?.(existing);
      if (gen !== this.generation || this.chokidarWatcher !== opened) return;
      this.retryWaitMs = 0;
      this.emit("ready");
    };
    this.primed = prime().catch(error => { if (gen === this.generation) this.emit("error", error); });
  }

  // One watch on the root tells whether an instance is free. While none is, the
  // tree is walked instead, and the next wait starts when that walk has ended.
  private scheduleReopen(): void {
    const gen = this.generation;
    this.retryWaitMs = Math.min(this.retryWaitMs ? this.retryWaitMs * 2 : this.retryFirstMs, RETRY_MAX_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.reopenOrWalk(gen).catch((error) => { if (gen === this.generation) this.emit("error", error); })
        .then(() => { if (gen === this.generation && !this.chokidarWatcher) this.scheduleReopen(); });
    }, this.retryWaitMs);
    this.retryTimer.unref?.();
  }

  private async reopenOrWalk(gen: number): Promise<void> {
    await this.walked.catch(() => {}); // reported by the start that began it
    if (gen !== this.generation) return;
    try { fs.watch(this.watchPath, () => {}).close(); }
    catch { return this.walkTree(gen, true); }
    const seen = new Map(this.knownMtime), waited = this.retryWaitMs;
    this.stop();
    this.knownMtime = seen;
    this.retryWaitMs = waited;
    this.resuming = true;
    this.start();
  }

  stop(): void {
    this.generation++;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    this.retryWaitMs = 0;
    this.resuming = false;
    this.scanController.abort();
    if (this.fsWatcher) {
      this.fsWatcher.close();
      this.fsWatcher = null;
    }
    if (this.chokidarWatcher) {
      this.chokidarWatcher.close();
      this.chokidarWatcher = null;
    }
    for (const timer of this.probeTimers.values()) {
      clearTimeout(timer);
    }
    this.probeTimers.clear();
    if (this.rescanTimer) {
      clearTimeout(this.rescanTimer);
      this.rescanTimer = null;
    }
    this.rescanRequested = false;
    this.rescanRunning = false;
    this.lastRescanEndedAt = 0;
    this.knownMtime.clear();
    this.isPrimed = false;
  }

  async restart(): Promise<void> {
    this.stop();
    const gen = this.generation;
    // Yield before re-opening: bun's native File Watcher thread holds an
    // os_unfair_lock during fs.watch teardown, and a back-to-back close→open
    // on the same path can deadlock the main thread against that worker.
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (gen === this.generation) this.start();
  }

  get isWatching(): boolean {
    return this.fsWatcher !== null || this.chokidarWatcher !== null;
  }
}
