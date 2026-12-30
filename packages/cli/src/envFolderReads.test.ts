import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { BoundedReads, FolderNotReadableError } from "./knownValueMatcher.js";
import { KnownValueStore, redactKnownValues } from "./knownValueRedaction.js";
import { envFolders, errorOf, hiddenAs } from "./test-helpers/envFolders.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

const it = envFolders("env-reads");
const HIDDEN = hiddenAs("SERVICE_PASSWORD");
const never = () => new Promise<never>(() => {});
const listFile = () => path.join(it.configDir, "env-folders.json");
let store: KnownValueStore;
let lines: string[] = [];

function boot(tickMs = 3_600_000): KnownValueStore {
  store = new KnownValueStore({ home: it.home, configDir: it.configDir, env: () => ({}), log: (line) => lines.push(line), reads: { answerMs: 400, retryMs: 60, retryMaxMs: 200 } });
  store.start(tickMs);
  return store;
}
const pause = () => { (store as any).syncReadsBlockedUntil = Date.now() + 60_000; };
const failure = (work: Promise<unknown>) => work.then(() => null, (e) => e);
const isHidden = (value: string) => redactKnownValues(value) === HIDDEN;

beforeEach(() => {
  lines = [];
  fs.rmSync(it.configDir, { recursive: true, force: true });
  fs.mkdirSync(it.configDir, { recursive: true });
  boot();
});
afterEach(() => { it.restoreReads(); store.stop(); });
afterAll(() => it.remove());

describe("a folder read on its own", () => {
  function knownFolders(count: number): Set<string> {
    const dirs = new Set<string>();
    for (let i = 0; i < count; i++) { const { dir } = it.folder(); store.trackCwd(dir); dirs.add(dir); }
    return dirs;
  }

  test("in a pause a new folder is ready without a read of the 200 known ones", async () => {
    const known = knownFolders(200);
    pause();
    const listed: string[] = [];
    it.intercept(fs.promises, "readdir", (dir) => { listed.push(dir); });
    const { dir, value } = it.folder();
    await store.folderReady(dir);
    expect(isHidden(value)).toBe(true);
    expect(listed).toEqual([dir]);
    expect(known.has(dir)).toBe(false);
  });

  test("in a pause naming a folder is enough", async () => {
    knownFolders(200);
    pause();
    const listed: string[] = [];
    it.intercept(fs.promises, "readdir", (dir) => { listed.push(dir); });
    const { dir, value } = it.folder();
    store.trackCwd(dir);
    await pollUntil(() => isHidden(value), "the folder's value is in force");
    expect(listed).toEqual([dir]);
  });

  test("a listing interrupted once: it throws without the folder's name, then the next try is ready", async () => {
    const { dir, value } = it.folder();
    it.intercept(fs, "readdirSync", (p) => { if (p === dir) throw errorOf("EINTR"); });
    let asked = 0;
    it.intercept(fs.promises, "readdir", (p) => { if (p === dir && ++asked === 1) throw errorOf("EINTR"); });
    const error = await failure(store.folderReady(dir));
    expect(error).toBeInstanceOf(FolderNotReadableError);
    expect(error.message).toBe("folder not readable yet");
    expect("code" in error).toBe(false);
    expect(await failure(store.folderReady(dir))).toBeInstanceOf(FolderNotReadableError);
    expect(asked).toBe(1);
    await Bun.sleep(80);
    await store.folderReady(dir);
    expect(asked).toBe(2);
    expect(isHidden(value)).toBe(true);
  });

  test("two callers share one read, and a folder that never answers leaves another one alone", async () => {
    pause();
    const stuck = it.folder();
    const other = it.folder();
    let asked = 0;
    it.intercept(fs.promises, "readdir", (p) => { if (p === stuck.dir) { asked++; return never(); } });
    const waits = [failure(store.folderReady(stuck.dir)), failure(store.folderReady(stuck.dir))];
    await store.folderReady(other.dir);
    expect(isHidden(other.value)).toBe(true);
    for (const error of await Promise.all(waits)) expect(error).toBeInstanceOf(FolderNotReadableError);
    expect(asked).toBe(1);
  });

  test("a folder that is gone and one closed to this user are ready", async () => {
    pause();
    const closed = it.folder().dir;
    it.intercept(fs.promises, "readdir", (p) => { if (p === closed) throw errorOf("EACCES"); });
    await store.folderReady(path.join(it.root, "gone"));
    await store.folderReady(closed);
  });

  test("a file found by the relist is read before its folder is ready", async () => {
    const { dir } = it.folder();
    await store.folderReady(dir);
    fs.writeFileSync(path.join(dir, ".env.other"), "OTHER_PASSWORD=made-up-second-88fk20\n");
    let open = () => {};
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const last = it.folder().dir;
    store.trackCwd(last);
    it.intercept(fs.promises, "readdir", (p) => (p === last ? gate : undefined));
    const relist = store.refreshDirs();
    await pollUntil(() => (store as any).envFiles.get(dir).length === 2, "the relist finds the file");
    await store.folderReady(dir);
    expect(redactKnownValues("made-up-second-88fk20")).toBe(hiddenAs("OTHER_PASSWORD"));
    open();
    await relist;
  });

  test("a build that fails is not in force", async () => {
    const { dir, value } = it.folder();
    const real = (store as any).collect;
    (store as any).collect = () => { throw new Error("no"); };
    expect(await failure(store.folderReady(dir))).toBeInstanceOf(FolderNotReadableError);
    (store as any).collect = real;
    await Bun.sleep(80);
    await store.folderReady(dir);
    expect(isHidden(value)).toBe(true);
  });
});

test("two reads without an answer refuse the rest until one answers", async () => {
  const reads = new BoundedReads(30);
  let answer = (_: string) => {};
  const first = reads.run(() => new Promise<string>((resolve) => { answer = resolve; }));
  void reads.run(never);
  const queued = failure(reads.run(async () => "queued"));
  expect(await queued).toBeInstanceOf(FolderNotReadableError);
  expect(await failure(reads.run(async () => "next"))).toBeInstanceOf(FolderNotReadableError);
  answer("late");
  expect(await first).toBe("late");
  expect(await reads.run(async () => "again")).toBe("again");
});

describe("folders over a restart", () => {
  const restart = () => { store.stop(); return boot(); };

  test("the values of the last start's folders are known again, and a file added since once a session names the folder", async () => {
    const { dir, file, value } = it.folder(".env.local");
    await store.folderReady(dir);
    const text = fs.readFileSync(listFile(), "utf8");
    expect(JSON.parse(text)).toEqual({ [dir]: [file] });
    expect(text).not.toContain(value);
    expect(fs.statSync(listFile()).mode & 0o777).toBe(0o600);

    store.stop();
    fs.writeFileSync(path.join(dir, ".env.other"), "OTHER_PASSWORD=made-up-added-31hd77\n");
    boot();
    await store.whenRecalled();
    expect(isHidden(value)).toBe(true);
    await store.folderReady(dir);
    expect(redactKnownValues("made-up-added-31hd77")).toBe(hiddenAs("OTHER_PASSWORD"));
    expect(JSON.parse(fs.readFileSync(listFile(), "utf8"))[dir]).toHaveLength(2);
  });

  test("one remembered file that never answers holds the start for the limit and no other file", async () => {
    const [stuck, other] = [it.folder(), it.folder()];
    await store.folderReady(stuck.dir);
    await store.folderReady(other.dir);
    store.stop();
    it.intercept(fs.promises, "stat", (p) => (p === stuck.file ? never() : undefined));
    const started = performance.now();
    boot();
    await store.whenRecalled();
    expect(performance.now() - started).toBeGreaterThan(300);
    expect(isHidden(other.value)).toBe(true);
  });

  test("a folder goes from the list with its last .env file; one that cannot be read stays", async () => {
    const [gone, emptied, closed] = [it.folder(), it.folder(), it.folder()];
    for (const { dir } of [gone, emptied, closed]) await store.folderReady(dir);
    fs.rmSync(emptied.file);
    await store.refreshDirs();
    store.stop();
    fs.rmSync(gone.dir, { recursive: true });
    it.intercept(fs.promises, "stat", (p) => { if (p === closed.file) throw errorOf("EACCES"); });
    boot();
    await store.whenRecalled();
    store.stop();
    expect(Object.keys(JSON.parse(fs.readFileSync(listFile(), "utf8")))).toEqual([closed.dir]);
  });

  test("a damaged list counts as empty and its content is not logged", () => {
    store.stop();
    fs.writeFileSync(listFile(), "{ made-up-damage");
    boot();
    expect(lines.filter((line) => line.includes("it is damaged"))).toHaveLength(1);
    expect(lines.join("\n")).not.toContain("made-up-damage");
  });

  test("a list that cannot be written holds nothing up, is told once, and is written by the next tick that can", async () => {
    store.stop();
    fs.rmSync(listFile(), { force: true });
    fs.mkdirSync(listFile()); // a directory where the list belongs
    boot(50);
    const [one, two] = [it.folder(), it.folder()];
    lines = [];
    await store.folderReady(one.dir);
    await store.folderReady(two.dir);
    expect(isHidden(one.value)).toBe(true);
    await Bun.sleep(150);
    const told = lines.filter((line) => line.includes("could not be written"));
    expect(told).toHaveLength(1);
    expect(told[0]).not.toContain(it.root);
    fs.rmdirSync(listFile());
    await pollUntil(() => fs.existsSync(listFile()), "the tick writes the list");
    expect(Object.keys(JSON.parse(fs.readFileSync(listFile(), "utf8")))).toEqual([one.dir, two.dir]);
  });
});

describe("a file whose read fails", () => {
  test("is opened on the loop once per state, and its value is hidden once it can be read", async () => {
    store.stop();
    const { dir, file, value } = it.folder();
    let broken = true;
    const refuse = (p: string) => { if (p === file && broken) throw errorOf("EINTR"); };
    const sync = it.intercept(fs, "readFileSync", refuse);
    it.intercept(fs.promises, "readFile", refuse);
    boot(30);
    store.trackCwd(dir);
    for (let i = 0; i < 5; i++) await store.rebuildSoon();
    await Bun.sleep(200);
    expect(sync.mock.calls.filter(([p]) => String(p) === file)).toHaveLength(1);
    expect(isHidden(value)).toBe(false);
    broken = false;
    await pollUntil(() => isHidden(value), "the value is in force");
    expect(sync.mock.calls.filter(([p]) => String(p) === file)).toHaveLength(1);
  });

  test("keeps the values it had, and its folder is not ready until the changed file was read", async () => {
    const { dir, file, value } = it.folder();
    await store.folderReady(dir);
    let broken = true;
    const refuse = (p: string) => { if (p === file && broken) throw errorOf("EIO"); };
    it.intercept(fs, "readFileSync", refuse);
    it.intercept(fs.promises, "readFile", refuse);
    fs.appendFileSync(file, "OTHER_PASSWORD=made-up-later-45mz08\n");
    await store.rebuildSoon();
    expect(isHidden(value)).toBe(true);
    expect(await failure(store.folderReady(dir))).toBeInstanceOf(FolderNotReadableError);
    broken = false;
    await pollUntil(async () => (await failure(store.folderReady(dir))) === null, "the folder is ready");
    expect(isHidden(value)).toBe(true);
    expect(redactKnownValues("made-up-later-45mz08")).toBe(hiddenAs("OTHER_PASSWORD"));
  });
});
