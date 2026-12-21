import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CachedJsonStore } from "./cachedJsonStore.js";
import { execFileSync } from "./proc.js";

// The flush itself, so a test awaits it instead of sleeping until a file looks done.
const flushOf = (store: CachedJsonStore<number>): Promise<void> =>
  (store as unknown as { flushAsync(): Promise<void> }).flushAsync();

// What a terminal's `cast` command does to the file: write a temp of its own and rename it over the store's file.
const RENAME_OTHER_FILE_IN =
  "const fs = require('fs'); fs.writeFileSync(process.argv[1], process.argv[3]); fs.renameSync(process.argv[1], process.argv[2]);";

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cjs-"));
  file = path.join(dir, "store.json");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const read = (): Record<string, unknown> | null =>
  fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf-8")) : null;

// A debounced flush is a timer plus an async write, so any fixed sleep races it
// on a loaded machine. Poll for the file instead and let the ceiling be generous:
// a real regression still fails, only the flake goes away.
const readFlushed = async (timeoutMs = 2000): Promise<Record<string, unknown>> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const disk = read();
    if (disk) return disk;
    if (Date.now() > deadline) throw new Error(`store never flushed to ${file}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe("CachedJsonStore", () => {
  it("reads back values written in-memory without touching disk first", () => {
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000 });
    store.set("a", 1);
    store.set("b", 2);
    // Long debounce + no flush yet → disk untouched, but reads hit the cache.
    expect(read()).toBeNull();
    expect(store.get("a")).toBe(1);
    expect(store.get("b")).toBe(2);
    expect(store.has("a")).toBe(true);
    expect(store.has("z")).toBe(false);
  });

  it("does NOT rewrite the file synchronously on every mutation", async () => {
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 5 });
    for (let i = 0; i < 100; i++) store.set(`k${i}`, i);
    // Still nothing on disk synchronously — the whole burst coalesces into one flush.
    expect(read()).toBeNull();
    const disk = await readFlushed();
    expect(Object.keys(disk).length).toBe(100);
    expect(disk.k42).toBe(42);
  });

  it("flushSync persists pending journal and reload sees it", () => {
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000 });
    store.set("a", 1);
    store.set("b", 2);
    store.flushSync();
    expect(read()).toEqual({ a: 1, b: 2 });

    const reloaded = new CachedJsonStore<number>({ filePath: file });
    expect(reloaded.get("a")).toBe(1);
    expect(reloaded.get("b")).toBe(2);
  });

  it("delete removes a key and the deletion persists", () => {
    fs.writeFileSync(file, JSON.stringify({ a: 1, b: 2 }));
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000 });
    expect(store.get("a")).toBe(1);
    store.delete("a");
    expect(store.has("a")).toBe(false);
    store.flushSync();
    expect(read()).toEqual({ b: 2 });
  });

  it("prunes entries rejected by keepOnLoad and persists the prune", () => {
    fs.writeFileSync(file, JSON.stringify({ live: 1, dead: 2, alsoDead: 3 }));
    const store = new CachedJsonStore<number>({
      filePath: file,
      flushDelayMs: 10_000,
      keepOnLoad: (k) => k === "live",
    });
    // Pruned immediately in memory…
    expect(store.has("dead")).toBe(false);
    expect(store.get("live")).toBe(1);
    // …and the prune is journaled, so flush writes the slim file.
    store.flushSync();
    expect(read()).toEqual({ live: 1 });
  });

  it("merge-on-flush preserves a concurrent external write to an untouched key", () => {
    fs.writeFileSync(file, JSON.stringify({ a: 1 }));
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000 });
    store.get("a"); // load
    store.set("b", 2); // our change

    // Another process appends key "c" to the same file before we flush.
    fs.writeFileSync(file, JSON.stringify({ a: 1, c: 99 }));

    store.flushSync();
    // Our "b" is written, the external "c" survives, and "a" is intact.
    expect(read()).toEqual({ a: 1, b: 2, c: 99 });
  });

  it("survives a corrupt file by starting empty", () => {
    fs.writeFileSync(file, "{ this is not json");
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000 });
    expect(store.get("a")).toBeUndefined();
    store.set("a", 1);
    store.flushSync();
    expect(read()).toEqual({ a: 1 });
  });

  it("async debounced flush coalesces a burst into a single durable write", async () => {
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 5 });
    store.set("a", 1);
    await new Promise((r) => setTimeout(r, 20));
    store.set("b", 2);
    // Poll rather than sleep a fixed 20ms: the debounce timer competes with
    // suite load, and a fixed wait loses that race just often enough to flake
    // the deploy gate. The deadline is generous; the pass condition is exact.
    const deadline = Date.now() + 2000;
    let last: Record<string, unknown> | null = null;
    while (Date.now() < deadline) {
      last = read();
      if (last && last.a === 1 && last.b === 2) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(last).toEqual({ a: 1, b: 2 });
  });
});

it("asynchronous pruning yields, bounds concurrency, and retains failed checks", async () => {
  fs.writeFileSync(file, JSON.stringify(Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`k${i}`, i]))));
  let active = 0;
  let peak = 0;
  let checked = 0;
  const store = new CachedJsonStore<number>({
    filePath: file,
    flushDelayMs: 10000,
    keepOnLoadAsync: async (key) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>(resolve => setImmediate(resolve));
      active--;
      checked++;
      if (key === "k1") throw new Error("transient I/O failure");
      return key === "k0";
    },
  });
  expect(store.get("k0")).toBe(0);
  expect(checked).toBe(0);
  await store.prune();
  expect(peak).toBeLessThanOrEqual(16);
  expect(checked).toBe(80);
  expect(store.getAll()).toEqual({ k0: 0, k1: 1 });
  store.flushSync();
  expect(read()).toEqual({ k0: 0, k1: 1 });
});

it("a delayed prune cannot delete a newer write, even after its journal flushed", async () => {
  fs.writeFileSync(file, JSON.stringify({ same: 1, changed: 2, deleted: 3, dead: 4 }));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const begun = new Promise<void>(resolve => { started = resolve; });
  const store = new CachedJsonStore<number>({
    filePath: file,
    flushDelayMs: 10000,
    keepOnLoadAsync: async () => { started(); await gate; return false; },
  });
  store.getAll();
  await begun;
  store.set("same", 1);
  store.set("changed", 20);
  store.delete("deleted");
  store.set("added", 5);
  store.flushSync();
  release();
  await store.prune();
  store.flushSync();
  expect(read()).toEqual({ same: 1, changed: 20, added: 5 });
});

describe("CachedJsonStore.reloadIfChanged", () => {
  it("adds what another writer put in the file, and keeps what this store has not flushed yet", () => {
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000 });
    store.set("mine", 1);
    store.flushSync();
    expect(store.get("theirs")).toBeUndefined();
    fs.writeFileSync(file, JSON.stringify({ mine: 9, theirs: 2, other: 3 })); // another process; a different size, so a new stamp
    store.set("mine", 5); // not flushed: stays ours
    store.reloadIfChanged();
    expect(store.get("theirs")).toBe(2);
    expect(store.get("other")).toBe(3);
    expect(store.get("mine")).toBe(5);
  });

  it("does not bring back a key this store deleted and has not flushed yet", () => {
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000 });
    store.set("a", 1);
    store.flushSync();
    store.delete("a");
    fs.writeFileSync(file, JSON.stringify({ a: 1, b: 22 }));
    store.reloadIfChanged();
    expect(store.has("a")).toBe(false);
    expect(store.get("b")).toBe(22);
  });

  it("leaves the cache alone when the file is gone or corrupt, and reads the file once per change", () => {
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000 });
    store.set("a", 1);
    store.flushSync();
    fs.writeFileSync(file, "{not json");
    store.reloadIfChanged();
    fs.rmSync(file);
    store.reloadIfChanged();
    expect(store.get("a")).toBe(1);
    const reads = spyOn(fs, "readFileSync");
    fs.writeFileSync(file, JSON.stringify({ a: 1, c: 3 }));
    store.reloadIfChanged();
    store.reloadIfChanged();
    expect(reads.mock.calls.length).toBe(1);
    reads.mockRestore();
    expect(store.get("c")).toBe(3);
  });

  it("does not bring back a delete or an overwrite whose flush is still writing, and keeps a write made meanwhile", async () => {
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000 });
    store.set("a", 1);
    store.set("b", 1);
    store.flushSync();
    const realWrite = fs.promises.writeFile;
    let entered!: () => void;
    const inWrite = new Promise<void>((r) => (entered = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const write = spyOn(fs.promises, "writeFile").mockImplementation(async (...args: Parameters<typeof realWrite>) => {
      entered();
      await gate;
      return realWrite(...args);
    });
    let flush: Promise<void>;
    try {
      store.delete("a");
      store.set("b", 2);
      flush = flushOf(store);
      await inWrite; // the journal is cleared and the old file is still on disk
      fs.writeFileSync(file, JSON.stringify({ a: 1, b: 1, c: 3 })); // another process; a new stamp
      store.reloadIfChanged();
      expect(store.has("a")).toBe(false);
      expect(store.get("b")).toBe(2);
      expect(store.get("c")).toBe(3);
    } finally {
      release();
    }
    await flush;
    write.mockRestore();
    // The flush merged on top of the file it read, saw the file move before the rename, and merged again.
    expect(read()).toEqual({ b: 2, c: 3 });
  });

  it("does not re-read its own async write", async () => {
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000 });
    store.set("a", 1);
    store.flushSync();
    store.reloadIfChanged(); // the exit-path write leaves the stamp stale: one read to catch up
    store.set("b", 2);
    await flushOf(store);
    expect(read()).toEqual({ a: 1, b: 2 });
    const reads = spyOn(fs, "readFileSync");
    store.reloadIfChanged();
    expect(reads.mock.calls.length).toBe(0);
    reads.mockRestore();
  });

  it("still reads the keys another process renamed into place right after this store's rename", async () => {
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000 });
    store.set("a", 1);
    store.flushSync();
    store.reloadIfChanged();
    store.set("b", 2);
    const realRename = fs.promises.rename;
    const theirs = path.join(dir, "theirs.json");
    const other = spyOn(fs.promises, "rename").mockImplementation(async (...args: Parameters<typeof realRename>) => {
      await realRename(...args);
      // The window the review named: the flush has renamed and has not yet recorded its stamp.
      execFileSync(process.execPath, ["-e", RENAME_OTHER_FILE_IN, theirs, file, JSON.stringify({ a: 1, b: 2, theirs: 7 })]);
    });
    try {
      await flushOf(store);
    } finally {
      other.mockRestore();
    }
    expect(read()).toEqual({ a: 1, b: 2, theirs: 7 });
    store.reloadIfChanged();
    expect(store.get("theirs")).toBe(7);
  });

  it("sees a file renamed into place with the same size and mtime", () => {
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000 });
    store.set("a", 1);
    store.flushSync();
    fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
    store.reloadIfChanged();
    const theirs = path.join(dir, "theirs.json");
    fs.writeFileSync(theirs, JSON.stringify({ a: 9 })); // the same length as {"a":1}
    fs.utimesSync(theirs, 1_700_000_000, 1_700_000_000);
    fs.renameSync(theirs, file); // a new inode under the old size and mtime
    store.reloadIfChanged();
    expect(store.get("a")).toBe(9);
  });

  it("still picks up a key another writer put in the file before this store's flush merged it", () => {
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000 });
    store.set("a", 1);
    store.flushSync();
    fs.writeFileSync(file, JSON.stringify({ a: 1, theirs: 5 }));
    store.set("a", 2);
    store.flushSync(); // merges `theirs` into the file without the cache knowing
    store.reloadIfChanged();
    expect(store.get("theirs")).toBe(5);
    expect(store.get("a")).toBe(2);
  });
});

describe("CachedJsonStore mode", () => {
  const modeOf = (): number => fs.statSync(file).mode & 0o777;
  // A permissive umask is what makes a missing mode show: the default file would come out 0666.
  let umask: number;
  beforeEach(() => { umask = process.umask(0); });
  afterEach(() => { process.umask(umask); });
  const posix = process.platform === "win32" ? it.skip : it;

  posix("writes the file with the given mode on the async flush", async () => {
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 5, mode: 0o600 });
    store.set("a", 1);
    await readFlushed();
    expect(modeOf()).toBe(0o600);
  });
  // atomicWriteFile keeps the mode of a file that is already there, so a file an older version wrote 0644 must be tightened.
  posix("writes the file with the given mode on the exit flush, even over a looser file already there", () => {
    fs.writeFileSync(file, "{}", { mode: 0o644 });
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000, mode: 0o600 });
    store.set("a", 1);
    store.flushSync();
    expect(modeOf()).toBe(0o600);
  });
  posix("creates the temp file with the mode already, so the data is never in a looser file", async () => {
    const realRename = fs.promises.rename;
    const modes: number[] = [];
    const spy = spyOn(fs.promises, "rename").mockImplementation(async (...args: Parameters<typeof realRename>) => {
      modes.push(fs.statSync(args[0] as string).mode & 0o777);
      return realRename(...args);
    });
    try {
      const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000, mode: 0o600 });
      store.set("a", 1);
      await flushOf(store);
    } finally {
      spy.mockRestore();
    }
    expect(modes).toEqual([0o600]);
  });
  posix("sets the mode itself on the async flush, so a stricter umask does not narrow it", async () => {
    process.umask(0o077);
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000, mode: 0o644 });
    store.set("a", 1);
    await flushOf(store);
    expect(modeOf()).toBe(0o644);
  });
  posix("a looser file at the old fixed temp name is neither used nor leaked", async () => {
    fs.writeFileSync(`${file}.tmp`, "{}", { mode: 0o666 });
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 5, mode: 0o600 });
    store.set("a", 1);
    await readFlushed();
    expect(modeOf()).toBe(0o600);
  });
});

describe("CachedJsonStore temp file", () => {
  const temps = (): string[] => fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"));

  it("is not shared with another writer: a flush never publishes the bytes of the other's temp as its own", async () => {
    const a = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000 });
    const b = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000 });
    a.set("a", 1);
    b.set("b", 2);
    const realWrite = fs.promises.writeFile;
    const realRename = fs.promises.rename;
    let bFlush: Promise<void> | undefined;
    let aPublished!: () => void;
    const aDone = new Promise<void>((r) => (aPublished = r));
    let bWritten!: () => void;
    const bHasWritten = new Promise<void>((r) => (bWritten = r));
    let writes = 0;
    const write = spyOn(fs.promises, "writeFile").mockImplementation(async (...args: Parameters<typeof realWrite>) => {
      const n = ++writes;
      await realWrite(...args);
      if (n === 1) {
        // The gap after a's write and before a stats its temp: another process's flush writes its temp now.
        bFlush = flushOf(b);
        await bHasWritten;
      } else if (n === 2) {
        bWritten();
        await aDone; // b goes on only once a has published
      }
    });
    const rename = spyOn(fs.promises, "rename").mockImplementation(async (...args: Parameters<typeof realRename>) => {
      await realRename(...args);
      aPublished();
    });
    try {
      await flushOf(a);
      expect(read()).toEqual({ a: 1 }); // what a wrote, not what b had in its temp
      await bFlush;
    } finally {
      write.mockRestore();
      rename.mockRestore();
    }
    // a's stamp is the stamp of its own file, so a reload reads what b published after it
    a.reloadIfChanged();
    expect(read()).toEqual({ a: 1, b: 2 }); // b saw the file move under its write and merged again
    expect(a.get("b")).toBe(2);
    expect(new CachedJsonStore<number>({ filePath: file }).getAll()).toEqual({ a: 1, b: 2 });
    expect(temps()).toEqual([]);
  });

  it("two stores flushing at once leave both keys on disk and no temp behind", async () => {
    const a = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000 });
    const b = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000 });
    a.set("a", 1);
    b.set("b", 2);
    await flushOf(a);
    await flushOf(b);
    expect(read()).toEqual({ a: 1, b: 2 });
    expect(new CachedJsonStore<number>({ filePath: file }).getAll()).toEqual({ a: 1, b: 2 });
    expect(temps()).toEqual([]);
  });

  it("is named so the exit flush sweeps one a crash stranded", async () => {
    const realRename = fs.promises.rename;
    let tmp = "";
    const spy = spyOn(fs.promises, "rename").mockImplementation(async (...args: Parameters<typeof realRename>) => {
      tmp = args[0] as string;
      return realRename(...args);
    });
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000 });
    try {
      store.set("a", 1);
      await flushOf(store);
    } finally {
      spy.mockRestore();
    }
    // What a crash between the write and the rename leaves: the temp, an hour old.
    fs.writeFileSync(tmp, "{}");
    const hourAgo = new Date(Date.now() - 3_600_000);
    fs.utimesSync(tmp, hourAgo, hourAgo);
    store.set("b", 2);
    store.flushSync();
    expect(temps()).toEqual([]);
    expect(read()).toEqual({ a: 1, b: 2 });
  });

  it("leaves no temp behind after a flush, and none after a rename that failed, and the next flush still writes", async () => {
    const store = new CachedJsonStore<number>({ filePath: file, flushDelayMs: 10_000 });
    store.set("a", 1);
    await flushOf(store);
    expect(temps()).toEqual([]);
    const failing = spyOn(fs.promises, "rename").mockRejectedValueOnce(new Error("EXDEV"));
    store.set("b", 2);
    try {
      await flushOf(store);
    } finally {
      failing.mockRestore();
    }
    expect(temps()).toEqual([]);
    expect(read()).toEqual({ a: 1 });
    await flushOf(store); // the journal was kept for a retry
    expect(read()).toEqual({ a: 1, b: 2 });
    expect(temps()).toEqual([]);
  });
});
